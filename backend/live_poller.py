"""Resilient background live-feed poller (Phase 2): merges vehicles, vehicles_info, trip_updates, and static GTFS."""

from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import random
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable

import httpx

from backend.alerts import AlertManager
from backend.db import DatabaseStore, haversine_m
from backend.eta_tracker import EtaAccuracyLogger
from backend.history_logger import HistoryLogger
from backend.models import (
    Bus,
    BusModelResolver,
    BusType,
    BusTypeClassifier,
    EtaLabel,
    RouteKeyResolver,
    ServiceStatus,
    UpcomingStopEta,
    format_registration_plate,
    looks_like_raw_id,
    sanitize_stop_name,
)

logger = logging.getLogger("bmtc.live_poller")

FetchJsonFn = Callable[[str, float], Awaitable[Any]]

_DEFAULT_CITY_SPEED_MPS = 6.3  # ~22.7 km/h calibrated Bengaluru cruising speed
_MAX_VALID_ETA_SEC = 7200  # 2 hours max cap to avoid absurd values
_DWELL_PER_STOP_SEC = 6  # ~6s average dwell overhead per intermediate stop
_ROUTE_DETOUR_FACTOR = 1.12


def _is_ac_bus(bus: Bus) -> bool:
    return "ac" in bus.tags or bus.bus_type in (
        BusType.AC_VOLVO,
        BusType.VAJRA,
        BusType.VAYU_VAJRA,
    )


def _bus_matches_filter_token(bus: Bus, token: str) -> bool:
    tok = token.strip().lower()
    if not tok or tok == "all":
        return True
    if tok == "ac":
        return _is_ac_bus(bus)
    if tok == "non_ac":
        return not _is_ac_bus(bus)
    if tok == "regular":
        return bus.bus_type == BusType.ORDINARY and bus.service_family != "express"
    if tok == "express":
        return bus.type_key == "express" or bus.service_family == "express"
    if tok == "low_floor":
        return "low_floor" in bus.tags or bus.bus_type == BusType.LOW_FLOOR
    if tok == "electric":
        return "electric" in bus.tags or bus.bus_type == BusType.ELECTRIC
    return bus.bus_type.value == tok


def _compute_filter_counts(buses: list[Bus]) -> dict[str, int]:
    counts: dict[str, int] = {
        "all": len(buses),
        "regular": 0,
        "express": 0,
        "ac": 0,
        "non_ac": 0,
        "electric": 0,
        "low_floor": 0,
        "vayu_vajra": 0,
        "vajra": 0,
        "ac_volvo": 0,
        "ordinary": 0,
        "old_non_lowfloor": 0,
        "feeder": 0,
        "unknown": 0,
    }
    for b in buses:
        if _is_ac_bus(b):
            counts["ac"] += 1
        else:
            counts["non_ac"] += 1
        if b.service_family == "express" or b.type_key == "express":
            counts["express"] += 1
        elif b.bus_type == BusType.ORDINARY:
            counts["regular"] += 1
        if "low_floor" in b.tags or b.bus_type == BusType.LOW_FLOOR:
            counts["low_floor"] += 1
        bt = b.bus_type.value
        counts[bt] = counts.get(bt, 0) + 1
    return counts


def _iso_utc(ts: float | int) -> str:
    return (
        datetime.fromtimestamp(float(ts), tz=timezone.utc)
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z")
    )


def _is_valid_coord(lat: Any, lon: Any) -> bool:
    if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
        return False
    if isinstance(lat, bool) or isinstance(lon, bool):
        return False
    if not (math.isfinite(lat) and math.isfinite(lon)):
        return False
    if not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
        return False
    if lat == 0.0 and lon == 0.0:
        return False
    return True


def _bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def _angle_diff(a: float, b: float) -> float:
    d = abs(a - b) % 360.0
    return 360.0 - d if d > 180.0 else d


def _match_direction_and_stop(
    lat: float,
    lon: float,
    heading: float | None,
    working: str,
    route_id: str,
    db_store: DatabaseStore,
    max_dist_m: float = 3000.0,
) -> tuple[int | None, list[dict[str, Any]], int | None, float]:
    """Match a bus to direction_id (0 or 1), its ordered stops, nearest stop index, and match score."""
    preferred_dir: int | None = None
    if "~" in working:
        try:
            preferred_dir = int(working.split("~", 1)[1])
        except ValueError:
            preferred_dir = None

    candidates: list[tuple[float, int, list[dict[str, Any]], int]] = []
    dirs_to_check = [preferred_dir] if preferred_dir in (0, 1) else [0, 1]

    for d_id in dirs_to_check:
        stops = db_store.get_route_ordered_stops(route_id, d_id)
        if not stops:
            continue
        best_idx = -1
        best_dist = 1e12
        for idx, st in enumerate(stops):
            dist = haversine_m(lat, lon, st["lat"], st["lon"])
            if dist < best_dist:
                best_dist = dist
                best_idx = idx
        if best_idx == -1 or best_dist > max_dist_m:
            continue
        score = best_dist
        if heading is not None and best_idx + 1 < len(stops):
            nxt = stops[best_idx + 1]
            brg = _bearing_deg(lat, lon, nxt["lat"], nxt["lon"])
            score += _angle_diff(heading, brg) * 3.0
        candidates.append((score, d_id, stops, best_idx))

    if not candidates and preferred_dir in (0, 1):
        # Retry other direction if ~N didn't match
        other = 1 - preferred_dir
        stops = db_store.get_route_ordered_stops(route_id, other)
        if stops:
            best_idx = min(
                range(len(stops)),
                key=lambda i: haversine_m(lat, lon, stops[i]["lat"], stops[i]["lon"]),
            )
            best_dist = haversine_m(lat, lon, stops[best_idx]["lat"], stops[best_idx]["lon"])
            if best_dist <= max_dist_m:
                return other, stops, best_idx, best_dist

    if not candidates:
        return preferred_dir, [], None, 1e12

    candidates.sort(key=lambda c: c[0])
    score, d_id, stops, best_idx = candidates[0]
    return d_id, stops, best_idx, score


def _build_stop_distance_lookup(
    lat: float,
    lon: float,
    stops: list[dict[str, Any]],
    nearest_idx: int | None,
) -> dict[str, tuple[int, int]]:
    """Map upcoming stop_id -> (stops_away, distance_along_m)."""
    if not stops or nearest_idx is None or nearest_idx < 0 or nearest_idx >= len(stops):
        return {}
    d_nearest = haversine_m(lat, lon, stops[nearest_idx]["lat"], stops[nearest_idx]["lon"])
    start_idx = nearest_idx if (d_nearest > 60.0 or nearest_idx == len(stops) - 1) else nearest_idx + 1
    out: dict[str, tuple[int, int]] = {}
    cum_m = haversine_m(lat, lon, stops[start_idx]["lat"], stops[start_idx]["lon"]) * 1.2
    prev_lat, prev_lon = stops[start_idx]["lat"], stops[start_idx]["lon"]
    for i in range(start_idx, len(stops)):
        st = stops[i]
        if i > start_idx:
            cum_m += haversine_m(prev_lat, prev_lon, st["lat"], st["lon"]) * 1.2
            prev_lat, prev_lon = st["lat"], st["lon"]
        out[st["stop_id"]] = ((i - start_idx) + 1, int(round(cum_m)))
    return out


def _estimate_upcoming_from_route(
    lat: float,
    lon: float,
    speed: float | None,
    stops: list[dict[str, Any]],
    nearest_idx: int,
    max_stops: int = 8,
) -> list[UpcomingStopEta]:
    if not stops or nearest_idx < 0 or nearest_idx >= len(stops):
        return []
    eff_speed = speed if (speed is not None and speed >= 2.0) else _DEFAULT_CITY_SPEED_MPS

    out: list[UpcomingStopEta] = []
    # Start from nearest_idx if bus is > 60m away, else nearest_idx + 1
    d_nearest = haversine_m(lat, lon, stops[nearest_idx]["lat"], stops[nearest_idx]["lon"])
    start_idx = nearest_idx if (d_nearest > 60.0 or nearest_idx == len(stops) - 1) else nearest_idx + 1

    cum_m = haversine_m(lat, lon, stops[start_idx]["lat"], stops[start_idx]["lon"]) * _ROUTE_DETOUR_FACTOR
    prev_lat, prev_lon = stops[start_idx]["lat"], stops[start_idx]["lon"]

    for i in range(start_idx, min(len(stops), start_idx + max_stops)):
        st = stops[i]
        stops_away = (i - start_idx) + 1
        if i > start_idx:
            cum_m += haversine_m(prev_lat, prev_lon, st["lat"], st["lon"]) * _ROUTE_DETOUR_FACTOR
            prev_lat, prev_lon = st["lat"], st["lon"]
        dwell_s = max(0, stops_away - 1) * _DWELL_PER_STOP_SEC
        eta_s = max(0, min(_MAX_VALID_ETA_SEC, int(round(cum_m / eff_speed)) + dwell_s))
        out.append(
            UpcomingStopEta(
                stop_id=st["stop_id"],
                stop_name=st["stop_name"],
                stop_name_kn=st.get("stop_name_kn"),
                stop_sequence=st.get("stop_sequence"),
                eta_seconds=eta_s,
                eta_label=EtaLabel.ESTIMATED,
                stops_away=stops_away,
                distance_along_m=int(round(cum_m)),
            )
        )
    return out


def _extract_info_and_tu(
    info_payload: Any, trip_updates_payload: Any
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    info_map: dict[str, dict[str, Any]] = {}
    if isinstance(info_payload, dict) and isinstance(info_payload.get("v"), dict):
        for k, val in info_payload["v"].items():
            if isinstance(k, str) and isinstance(val, dict):
                info_map[k] = val

    tu_by_vehicle: dict[str, dict[str, Any]] = {}
    if isinstance(trip_updates_payload, dict) and isinstance(
        trip_updates_payload.get("entity"), list
    ):
        for ent in trip_updates_payload["entity"]:
            if not isinstance(ent, dict):
                continue
            tu = ent.get("tripUpdate")
            if not isinstance(tu, dict):
                continue
            vid = None
            veh = tu.get("vehicle")
            if isinstance(veh, dict) and isinstance(veh.get("id"), str):
                vid = veh["id"]
            elif isinstance(ent.get("id"), str) and ent["id"].startswith("tu-"):
                vid = ent["id"][3:]
            if vid:
                tu_by_vehicle[vid] = tu
    return info_map, tu_by_vehicle


def parse_gtfs_rt_snapshot(
    vp_payload: Any,
    info_payload: Any,
    trip_updates_payload: Any,
    classifier: BusTypeClassifier,
    db_store: DatabaseStore,
    now_epoch: float | None = None,
    *,
    prev_fixes: dict[str, dict[str, Any]] | None = None,
    min_jitter_m: float = 8.0,
    max_jump_mps: float = 40.0,
    stale_fix_seconds: int = 180,
    model_resolver: BusModelResolver | None = None,
    route_resolver: RouteKeyResolver | None = None,
) -> tuple[list[Bus], dict[str, Any]]:
    """Validate and normalize GTFS-RT vehicle_positions.json behind the same Bus model."""
    if not isinstance(vp_payload, dict):
        raise ValueError("GTFS-RT payload must be a JSON object")
    entities = vp_payload.get("entity")
    if not isinstance(entities, list):
        raise ValueError("GTFS-RT payload missing list 'entity'")

    ref_now = now_epoch if now_epoch is not None else time.time()
    header = vp_payload.get("header") if isinstance(vp_payload.get("header"), dict) else {}
    try:
        fallback_ts = float(header.get("timestamp", 0))
    except (TypeError, ValueError):
        fallback_ts = 0.0
    if fallback_ts <= 0:
        fallback_ts = ref_now

    raw_rows: list[list[Any]] = []
    vp_trips: dict[str, str] = {}
    extra_dropped = 0
    for ent in entities:
        if not isinstance(ent, dict) or not isinstance(ent.get("vehicle"), dict):
            extra_dropped += 1
            continue
        veh_wrap = ent["vehicle"]
        pos = veh_wrap.get("position")
        if not isinstance(pos, dict):
            extra_dropped += 1
            continue
        v_desc = veh_wrap.get("vehicle") if isinstance(veh_wrap.get("vehicle"), dict) else {}
        vid = (
            v_desc.get("id")
            or v_desc.get("label")
            or v_desc.get("licensePlate")
            or ent.get("id")
        )
        if not isinstance(vid, str) or not vid.strip():
            extra_dropped += 1
            continue
        vid = vid.strip()
        trip = veh_wrap.get("trip") if isinstance(veh_wrap.get("trip"), dict) else {}
        route_id = trip.get("routeId") if isinstance(trip.get("routeId"), str) else ""
        trip_id = trip.get("tripId") if isinstance(trip.get("tripId"), str) else None
        if trip_id:
            vp_trips[vid] = trip_id
        try:
            fix_ts = float(veh_wrap.get("timestamp", 0))
        except (TypeError, ValueError):
            fix_ts = 0.0
        if fix_ts <= 0:
            fix_ts = fallback_ts

        raw_rows.append(
            [
                vid,
                route_id,
                pos.get("latitude"),
                pos.get("longitude"),
                pos.get("bearing"),
                fix_ts,
                "",
                [],
                None,
            ]
        )

    info_map, tu_by_vehicle = _extract_info_and_tu(info_payload, trip_updates_payload)
    buses, meta = _parse_normalized_rows(
        raw_rows,
        fallback_ts=fallback_ts,
        info_map=info_map,
        tu_by_vehicle=tu_by_vehicle,
        classifier=classifier,
        db_store=db_store,
        ref_now=ref_now,
        source="reclaim_gtfs_rt",
        gtfs_rt_trips=vp_trips,
        prev_fixes=prev_fixes,
        min_jitter_m=min_jitter_m,
        max_jump_mps=max_jump_mps,
        stale_fix_seconds=stale_fix_seconds,
        model_resolver=model_resolver,
        route_resolver=route_resolver,
    )
    meta["dropped"] += extra_dropped
    meta["feed_timestamp"] = fallback_ts
    return buses, meta


def parse_live_snapshot(
    vehicles_payload: Any,
    info_payload: Any,
    trip_updates_payload: Any,
    classifier: BusTypeClassifier,
    db_store: DatabaseStore,
    now_epoch: float | None = None,
    *,
    prev_fixes: dict[str, dict[str, Any]] | None = None,
    min_jitter_m: float = 8.0,
    max_jump_mps: float = 40.0,
    stale_fix_seconds: int = 180,
    model_resolver: BusModelResolver | None = None,
    route_resolver: RouteKeyResolver | None = None,
) -> tuple[list[Bus], dict[str, Any]]:
    """Validate and merge vehicles.json + vehicles_info.json + trip_updates.json."""
    if not isinstance(vehicles_payload, dict):
        raise ValueError("vehicles payload must be a JSON object")
    raw_rows = vehicles_payload.get("v")
    if not isinstance(raw_rows, list):
        raise ValueError("vehicles payload missing list 'v'")

    info_map, tu_by_vehicle = _extract_info_and_tu(info_payload, trip_updates_payload)
    ref_now = now_epoch if now_epoch is not None else time.time()
    fallback_ts = vehicles_payload.get("t")
    if not isinstance(fallback_ts, (int, float)) or isinstance(fallback_ts, bool) or fallback_ts <= 0:
        fallback_ts = ref_now

    buses, meta = _parse_normalized_rows(
        raw_rows,
        fallback_ts=float(fallback_ts),
        info_map=info_map,
        tu_by_vehicle=tu_by_vehicle,
        classifier=classifier,
        db_store=db_store,
        ref_now=ref_now,
        source="reclaim_primary",
        prev_fixes=prev_fixes,
        min_jitter_m=min_jitter_m,
        max_jump_mps=max_jump_mps,
        stale_fix_seconds=stale_fix_seconds,
        model_resolver=model_resolver,
        route_resolver=route_resolver,
    )
    meta["feed_timestamp"] = float(fallback_ts)
    return buses, meta


def _parse_normalized_rows(
    raw_rows: list[Any],
    *,
    fallback_ts: float,
    info_map: dict[str, dict[str, Any]],
    tu_by_vehicle: dict[str, dict[str, Any]],
    classifier: BusTypeClassifier,
    db_store: DatabaseStore,
    ref_now: float,
    source: str,
    gtfs_rt_trips: dict[str, str] | None = None,
    prev_fixes: dict[str, dict[str, Any]] | None = None,
    min_jitter_m: float = 8.0,
    max_jump_mps: float = 40.0,
    stale_fix_seconds: int = 180,
    model_resolver: BusModelResolver | None = None,
    route_resolver: RouteKeyResolver | None = None,
) -> tuple[list[Bus], dict[str, Any]]:

    active_model_resolver = model_resolver or BusModelResolver()
    active_route_resolver = route_resolver or RouteKeyResolver()
    buses: list[Bus] = []
    dropped = 0
    matched_info = 0
    matched_route = 0
    matched_trip = 0
    out_of_service_cnt = 0
    jitter_filtered_cnt = 0
    jump_filtered_cnt = 0

    raw_distributions: dict[str, dict[str, int]] = {
        "service": {},
        "ac": {},
        "electric": {},
        "low_floor": {},
        "depot": {},
        "operator": {},
        "flags": {},
        "bus_type": {},
    }

    def _inc(bucket: str, key: Any) -> None:
        k = "null" if key is None or key == "" else str(key)
        d = raw_distributions[bucket]
        d[k] = d.get(k, 0) + 1

    for row in raw_rows:
        try:
            if not isinstance(row, (list, tuple)) or len(row) < 6:
                dropped += 1
                continue

            vehicle_no = row[0]
            if not isinstance(vehicle_no, str) or not vehicle_no.strip():
                dropped += 1
                continue
            vehicle_no = vehicle_no.strip()

            working = row[1] if isinstance(row[1], str) else ""
            lat = row[2]
            lon = row[3]
            if not _is_valid_coord(lat, lon):
                dropped += 1
                continue

            heading_raw = row[4]
            heading: float | None = None
            if (
                isinstance(heading_raw, (int, float))
                and not isinstance(heading_raw, bool)
                and math.isfinite(heading_raw)
            ):
                heading = float(heading_raw) % 360.0

            fix_ts = row[5]
            if (
                not isinstance(fix_ts, (int, float))
                or isinstance(fix_ts, bool)
                or not math.isfinite(fix_ts)
                or fix_ts <= 0
            ):
                fix_ts = fallback_ts

            out_lat = float(lat)
            out_lon = float(lon)
            est_speed: float | None = None
            if prev_fixes is not None:
                prev = prev_fixes.get(vehicle_no)
                if prev is None:
                    prev_fixes[vehicle_no] = {
                        "emitted_lat": out_lat,
                        "emitted_lon": out_lon,
                        "ts": float(fix_ts),
                        "speed": None,
                        "heading": heading,
                    }
                else:
                    dt = float(fix_ts) - float(prev["ts"])
                    if dt <= 0:
                        out_lat = float(prev["emitted_lat"])
                        out_lon = float(prev["emitted_lon"])
                        est_speed = prev.get("speed")
                        if heading is None:
                            heading = prev.get("heading")
                    else:
                        dist_m = haversine_m(
                            prev["emitted_lat"], prev["emitted_lon"], out_lat, out_lon
                        )
                        speed_mps = dist_m / dt
                        if dist_m < min_jitter_m and dt < 30.0:
                            out_lat = float(prev["emitted_lat"])
                            out_lon = float(prev["emitted_lon"])
                            est_speed = 0.0 if (dist_m < 2.0 and dt >= 10.0) else prev.get("speed")
                            prev["speed"] = est_speed
                            if heading is None:
                                heading = prev.get("heading")
                            else:
                                prev["heading"] = heading
                            jitter_filtered_cnt += 1
                        elif speed_mps > max_jump_mps and dist_m > 250.0:
                            cand_lat = prev.get("jump_cand_lat")
                            cand_lon = prev.get("jump_cand_lon")
                            cand_ts = prev.get("jump_cand_ts")
                            confirmed = False
                            if cand_lat is not None and cand_lon is not None and cand_ts is not None:
                                cdt = float(fix_ts) - float(cand_ts)
                                if (
                                    cdt > 0
                                    and haversine_m(cand_lat, cand_lon, out_lat, out_lon) / cdt
                                    <= max_jump_mps
                                ):
                                    confirmed = True
                            if confirmed:
                                if heading is None and haversine_m(prev["emitted_lat"], prev["emitted_lon"], out_lat, out_lon) >= min_jitter_m:
                                    heading = round(_bearing_deg(prev["emitted_lat"], prev["emitted_lon"], out_lat, out_lon), 1)
                                elif heading is None:
                                    heading = prev.get("heading")
                                prev["jump_cand_lat"] = None
                                prev["jump_cand_lon"] = None
                                prev["jump_cand_ts"] = None
                                prev["emitted_lat"] = out_lat
                                prev["emitted_lon"] = out_lon
                                prev["ts"] = float(fix_ts)
                                prev["heading"] = heading
                                est_speed = prev.get("speed")
                            else:
                                prev["jump_cand_lat"] = out_lat
                                prev["jump_cand_lon"] = out_lon
                                prev["jump_cand_ts"] = float(fix_ts)
                                out_lat = float(prev["emitted_lat"])
                                out_lon = float(prev["emitted_lon"])
                                est_speed = prev.get("speed")
                                if heading is None:
                                    heading = prev.get("heading")
                                jump_filtered_cnt += 1
                        else:
                            if heading is None:
                                if dist_m >= min_jitter_m:
                                    heading = round(
                                        _bearing_deg(
                                            prev["emitted_lat"], prev["emitted_lon"], out_lat, out_lon
                                        ),
                                        1,
                                    )
                                else:
                                    heading = prev.get("heading")
                            prev["jump_cand_lat"] = None
                            prev["jump_cand_lon"] = None
                            prev["jump_cand_ts"] = None
                            if 4.0 <= dt <= 180.0 and dist_m >= min_jitter_m:
                                inst_speed = min(22.0, speed_mps)
                                prev_s = prev.get("speed")
                                est_speed = (
                                    inst_speed
                                    if prev_s is None
                                    else (0.55 * inst_speed + 0.45 * float(prev_s))
                                )
                            else:
                                est_speed = prev.get("speed")
                            prev["emitted_lat"] = out_lat
                            prev["emitted_lon"] = out_lon
                            prev["ts"] = float(fix_ts)
                            prev["speed"] = est_speed
                            prev["heading"] = heading

            flags = row[6] if len(row) > 6 and isinstance(row[6], str) else ""
            raw_etas = row[7] if len(row) > 7 and isinstance(row[7], list) else []
            explicit_route = (
                row[8].strip()
                if len(row) > 8 and isinstance(row[8], str) and row[8].strip()
                else None
            )

            info = info_map.get(vehicle_no)
            if info is not None:
                matched_info += 1

            tu = tu_by_vehicle.get(vehicle_no)
            tu_route_id = (
                tu.get("trip", {}).get("routeId")
                if isinstance(tu, dict) and isinstance(tu.get("trip"), dict)
                else None
            )
            tu_trip_id = (
                tu.get("trip", {}).get("tripId")
                if isinstance(tu, dict) and isinstance(tu.get("trip"), dict)
                else None
            )

            info_route = (
                info.get("route").strip()
                if info and isinstance(info.get("route"), str) and info.get("route").strip()
                else None
            )
            info_working = (
                info.get("working").strip()
                if info and isinstance(info.get("working"), str) and info.get("working").strip()
                else None
            )

            classified = classifier.classify_detailed(
                vehicle_no, info, flags, has_route=True
            )
            bus_type = classified["bus_type"]
            tags = classified["tags"]
            _inc("service", info.get("service") if isinstance(info, dict) else None)
            _inc("ac", info.get("ac") if isinstance(info, dict) else None)
            _inc("electric", info.get("electric") if isinstance(info, dict) else None)
            _inc("low_floor", info.get("low_floor") if isinstance(info, dict) else None)
            _inc("depot", info.get("depot") if isinstance(info, dict) else None)
            _inc("operator", info.get("operator") if isinstance(info, dict) else None)
            _inc("flags", flags or "none")
            _inc("bus_type", bus_type.value)

            resolved_no, lookup_long_name, route_candidates, variant_dir = active_route_resolver.resolve(
                working_id=working or info_working or tu_route_id,
                route_hint=info_route or explicit_route,
                bus_type=bus_type,
                flags=flags,
                info=info,
                db_store=db_store,
            )
            resolved_id = route_candidates[0] if route_candidates else None
            route_no = (
                info_route
                if (info_route and not looks_like_raw_id(info_route))
                else explicit_route
                if (explicit_route and not looks_like_raw_id(explicit_route))
                else resolved_no
            )
            if not route_no or looks_like_raw_id(route_no):
                route_no = "Route not in timetable"
            route_long_name = lookup_long_name

            if resolved_id or (route_no and route_no != "Route not in timetable"):
                matched_route += 1

            svc_status = classifier.determine_service_status(
                info, flags, has_route=bool(route_no and route_no != "Route not in timetable" or resolved_id)
            )
            in_service = svc_status != ServiceStatus.OUT_OF_SERVICE
            if not in_service:
                out_of_service_cnt += 1

            # Match best candidate route_id + direction + nearest stop using bus coordinates
            direction_id: int | None = variant_dir
            ordered_stops: list[dict[str, Any]] = []
            nearest_idx: int | None = None
            if route_candidates:
                best_score = 1e12
                for cand_rid in route_candidates[:4]:
                    c_dir, c_stops, c_nearest, c_score = _match_direction_and_stop(
                        out_lat, out_lon, heading, working or "", cand_rid, db_store
                    )
                    if c_stops and c_nearest is not None and c_score < best_score:
                        best_score = c_score
                        resolved_id = cand_rid
                        direction_id = c_dir
                        ordered_stops = c_stops
                        nearest_idx = c_nearest
                    elif direction_id is None and c_dir is not None:
                        direction_id = c_dir

            if resolved_id:
                rmeta = db_store.get_route_meta(resolved_id)
                if rmeta:
                    route_long_name = rmeta.get("route_long_name")

            stop_dist_lookup = _build_stop_distance_lookup(
                out_lat, out_lon, ordered_stops, nearest_idx
            )

            upcoming: list[UpcomingStopEta] = []
            eta_label: EtaLabel | None = None

            # 1) Try GTFS-RT trip_updates.json
            if isinstance(tu, dict) and isinstance(tu.get("stopTimeUpdate"), list):
                for idx_tu, stu in enumerate(tu["stopTimeUpdate"]):
                    if not isinstance(stu, dict):
                        continue
                    sid = stu.get("stopId")
                    if not isinstance(sid, str) or not sid:
                        continue
                    arr_obj = stu.get("arrival") or stu.get("departure") or {}
                    t_raw = arr_obj.get("time") if isinstance(arr_obj, dict) else None
                    if t_raw is None:
                        continue
                    try:
                        t_epoch = int(t_raw)
                    except (TypeError, ValueError):
                        continue
                    eta_s = t_epoch - int(ref_now)
                    if eta_s < -30 or eta_s > _MAX_VALID_ETA_SEC:
                        continue
                    eta_s = max(0, eta_s)
                    st = db_store.get_stop(sid)
                    sd_info = stop_dist_lookup.get(sid)
                    upcoming.append(
                        UpcomingStopEta(
                            stop_id=sid,
                            stop_name=sanitize_stop_name(st["stop_name"] if st else None),
                            stop_name_kn=st.get("stop_name_kn") if st else None,
                            stop_sequence=stu.get("stopSequence"),
                            eta_seconds=eta_s,
                            eta_label=EtaLabel.LIVE,
                            stops_away=sd_info[0] if sd_info else (idx_tu + 1),
                            distance_along_m=sd_info[1] if sd_info else None,
                        )
                    )
                    if len(upcoming) >= 10:
                        break
                if upcoming:
                    eta_label = EtaLabel.LIVE

            # 2) Try vehicles.json row[7] ([stop_seq, eta_sec, ...]) with held-out dwell/congestion calibration
            if not upcoming and len(raw_etas) >= 2 and ordered_stops:
                seq_map = {st["stop_sequence"]: st for st in ordered_stops}
                for i in range(0, len(raw_etas) - 1, 2):
                    seq_val = raw_etas[i]
                    eta_val = raw_etas[i + 1]
                    if not isinstance(seq_val, int) or not isinstance(eta_val, (int, float)):
                        continue
                    raw_eta_s = int(round(float(eta_val)))
                    if raw_eta_s < 0 or raw_eta_s > _MAX_VALID_ETA_SEC:
                        continue
                    # Adjust upstream reclaim row[7] horizon only when > 15s (short <10m under-predicts dwell by ~55-70s;
                    # >10m slightly over-predicts by ~6%)
                    if 15 < raw_eta_s < 600:
                        eta_s = min(_MAX_VALID_ETA_SEC, int(round(raw_eta_s * 1.04 + 55)))
                    elif raw_eta_s >= 600:
                        eta_s = max(60, min(_MAX_VALID_ETA_SEC, int(round(raw_eta_s * 0.94))))
                    else:
                        eta_s = raw_eta_s
                    st = seq_map.get(seq_val)
                    if st is None and 0 <= seq_val < len(ordered_stops):
                        st = ordered_stops[seq_val]
                    if st is None:
                        continue
                    sd_info = stop_dist_lookup.get(st["stop_id"])
                    upcoming.append(
                        UpcomingStopEta(
                            stop_id=st["stop_id"],
                            stop_name=st["stop_name"],
                            stop_name_kn=st.get("stop_name_kn"),
                            stop_sequence=st["stop_sequence"],
                            eta_seconds=eta_s,
                            eta_label=EtaLabel.LIVE,
                            stops_away=sd_info[0] if sd_info else (len(upcoming) + 1),
                            distance_along_m=sd_info[1] if sd_info else None,
                        )
                    )
                    if len(upcoming) >= 10:
                        break
                if upcoming:
                    eta_label = EtaLabel.LIVE

            # 3) Fall back to shape/distance-based ESTIMATED ETAs when in service
            if not upcoming and in_service and ordered_stops and nearest_idx is not None:
                upcoming = _estimate_upcoming_from_route(
                    out_lat, out_lon, est_speed, ordered_stops, nearest_idx
                )
                if upcoming:
                    eta_label = EtaLabel.ESTIMATED

            trip_id = (
                tu_trip_id
                if isinstance(tu_trip_id, str)
                else (gtfs_rt_trips.get(vehicle_no) if gtfs_rt_trips else None)
            )
            if trip_id or (resolved_id and direction_id is not None and upcoming):
                matched_trip += 1

            destination_en, destination_kn = db_store.resolve_destination(
                trip_id, resolved_id, direction_id, ordered_stops
            )
            if looks_like_raw_id(destination_en):
                destination_en = "Not available"
            model_id, model_verified, model_evidence = active_model_resolver.resolve_with_evidence(
                bus_type, info, flags, vehicle_no
            )

            next_stop = upcoming[0] if upcoming else None
            nearest_stop = (
                ordered_stops[nearest_idx]
                if (ordered_stops and nearest_idx is not None and 0 <= nearest_idx < len(ordered_stops))
                else None
            )
            fix_ts_int = int(round(fix_ts))
            fix_age_s = max(0, int(round(ref_now - float(fix_ts))))

            buses.append(
                Bus(
                    vehicle_no=vehicle_no,
                    plate_formatted=classified["plate_formatted"],
                    route_no=route_no,
                    route_id=resolved_id,
                    route_long_name=route_long_name,
                    trip_id=trip_id,
                    direction_id=direction_id,
                    lat=round(out_lat, 5),
                    lon=round(out_lon, 5),
                    heading=heading,
                    speed=round(est_speed, 1) if est_speed is not None else None,
                    updated_at=_iso_utc(fix_ts),
                    fix_timestamp=fix_ts_int,
                    fix_age_seconds=fix_age_s,
                    stale_fix=(fix_age_s >= stale_fix_seconds),
                    bus_type=bus_type,
                    type_key=classified["type_key"],
                    service_family=classified["service_family"],
                    ac=classified["ac"],
                    powertrain=classified["powertrain"],
                    low_floor=classified["low_floor"],
                    raw_flags=classified["raw_flags"],
                    tags=tags,
                    service_status=svc_status,
                    in_service=in_service,
                    next_stop_id=next_stop.stop_id if next_stop else None,
                    next_stop_name=next_stop.stop_name if next_stop else None,
                    next_stop_eta_seconds=next_stop.eta_seconds if next_stop else None,
                    nearest_stop_id=nearest_stop["stop_id"] if nearest_stop else None,
                    nearest_stop_sequence=nearest_stop["stop_sequence"] if nearest_stop else None,
                    eta_label=eta_label,
                    eta_status="available" if upcoming else "ETA unavailable",
                    upcoming_stops=upcoming,
                    depot=info.get("depot") if isinstance(info, dict) else None,
                    operator=info.get("operator") if isinstance(info, dict) else None,
                    source=source,
                    destination=destination_en,
                    destination_kn=destination_kn,
                    model_id=model_id,
                    model_verified=model_verified,
                    model_evidence=model_evidence,
                )
            )
        except Exception:
            dropped += 1

    meta = {
        "dropped": dropped,
        "matched_info": matched_info,
        "matched_route": matched_route,
        "matched_trip": matched_trip,
        "out_of_service": out_of_service_cnt,
        "jitter_filtered": jitter_filtered_cnt,
        "jump_filtered": jump_filtered_cnt,
        "raw_distributions": raw_distributions,
        "source": source,
    }
    return buses, meta


class LiveFeedPoller:
    """Polls upstream live feeds once per interval and retains last good snapshot."""

    def __init__(
        self,
        *,
        vehicles_url: str,
        info_url: str,
        trip_updates_url: str | None = None,
        vehicle_positions_url: str | None = None,
        snapshot_path: Path,
        poll_interval_seconds: float,
        timeout_seconds: float,
        classifier: BusTypeClassifier,
        db_store: DatabaseStore,
        model_resolver: BusModelResolver | None = None,
        route_resolver: RouteKeyResolver | None = None,
        fetcher: FetchJsonFn | None = None,
        eta_logger: EtaAccuracyLogger | None = None,
        history_logger: HistoryLogger | None = None,
        alert_manager: AlertManager | None = None,
        stale_fix_seconds: int = 180,
        hide_fix_seconds: int = 900,
        max_jump_mps: float = 40.0,
        min_jitter_m: float = 8.0,
        source_stale_threshold_seconds: float = 60.0,
        source_min_healthy_buses: int = 10,
    ) -> None:
        self.vehicles_url = vehicles_url
        self.info_url = info_url
        self.trip_updates_url = trip_updates_url
        self.vehicle_positions_url = vehicle_positions_url
        self.snapshot_path = snapshot_path
        self.poll_interval_seconds = poll_interval_seconds
        self.timeout_seconds = timeout_seconds
        self.classifier = classifier
        self.db_store = db_store
        self.model_resolver = model_resolver or BusModelResolver()
        self.route_resolver = route_resolver or RouteKeyResolver()
        self._custom_fetcher = fetcher
        self._eta_logger = eta_logger
        self._history_logger = history_logger
        self._alert_manager = alert_manager
        self.stale_fix_seconds = stale_fix_seconds
        self.hide_fix_seconds = hide_fix_seconds
        self.max_jump_mps = max_jump_mps
        self.min_jitter_m = min_jitter_m
        self.source_stale_threshold_seconds = source_stale_threshold_seconds
        self.source_min_healthy_buses = source_min_healthy_buses

        self._buses: list[Bus] = []
        self._prev_fixes: dict[str, dict[str, Any]] = {}
        self._raw_distributions: dict[str, dict[str, int]] = {}
        self._by_vehicle: dict[str, Bus] = {}
        self._by_route_id: dict[str, list[Bus]] = {}
        self._arrivals_by_stop: dict[str, list[dict[str, Any]]] = {}
        self._grid_cells: dict[str, list[Bus]] = {}
        self._compact_by_veh: dict[str, list[Any]] = {}
        self._compact_city_cache: tuple[int, dict[str, Any], bytes, bytes] | None = None
        self._http_etag: dict[str, str] = {}
        self._http_last_modified: dict[str, str] = {}
        self._http_body_cache: dict[str, Any] = {}
        self._backoff_until_epoch: float = 0.0
        self._dynamic_interval_s: float = poll_interval_seconds

        self._active_source: str = "reclaim_primary"
        self._source_switches: int = 0
        self._snapshot_version: int = 0
        self._started_epoch: float = time.time()
        self._last_good_epoch: float | None = None
        self._last_poll_ok: bool = False
        self._last_error: str | None = None
        self._consecutive_failures: int = 0
        self._recent_poll_ok: list[bool] = []
        self._bad_records_last: int = 0
        self._bad_records_total: int = 0
        self._matched_info: int = 0
        self._matched_route: int = 0
        self._matched_trip: int = 0
        self._out_of_service: int = 0
        self._source_credit: str = "reclaim.city"

        self._task: asyncio.Task[None] | None = None
        self._stop_event = asyncio.Event()
        self._seq_event = asyncio.Event()
        self._poll_lock = asyncio.Lock()
        self._client: httpx.AsyncClient | None = None

        self._load_disk_snapshot()

    @staticmethod
    def grid_cell_for(lon: float, lat: float, cell_deg: float = 0.02) -> str:
        return f"{int(math.floor(lon / cell_deg))}:{int(math.floor(lat / cell_deg))}"

    @staticmethod
    def _to_compact_row(b: Bus) -> list[Any]:
        # [veh, route_no, lat, lon, hdg, spd, type_key, flags, ts, route_id, model_id]
        st_char = "n" if not b.in_service else ("u" if b.service_status == ServiceStatus.WAITING else "")
        fl = b.raw_flags or st_char
        if b.stale_fix and "~" not in fl:
            fl = f"{fl}~"
        return [
            b.vehicle_no,
            b.route_no or "",
            b.lat,
            b.lon,
            round(b.heading) if b.heading is not None else None,
            round(b.speed, 1) if b.speed is not None else None,
            b.type_key or b.bus_type.value,
            fl,
            b.fix_timestamp,
            b.route_id or "",
            b.model_id or "",
        ]

    def _rebuild_indexes(self, buses: list[Bus]) -> None:
        by_veh: dict[str, Bus] = {}
        by_route: dict[str, list[Bus]] = {}
        by_stop: dict[str, list[dict[str, Any]]] = {}
        grid_cells: dict[str, list[Bus]] = {}
        compact_by_veh: dict[str, list[Any]] = {}

        for b in buses:
            by_veh[b.vehicle_no.upper()] = b
            compact_by_veh[b.vehicle_no.upper()] = self._to_compact_row(b)
            cell = self.grid_cell_for(b.lon, b.lat)
            grid_cells.setdefault(cell, []).append(b)
            if b.route_id:
                by_route.setdefault(b.route_id, []).append(b)
            if not b.in_service:
                continue
            for st in b.upcoming_stops:
                by_stop.setdefault(st.stop_id, []).append(
                    {
                        "route_id": b.route_id,
                        "route_no": b.route_no or "—",
                        "route_long_name": b.route_long_name or "",
                        "direction_id": b.direction_id,
                        "headsign": "",
                        "trip_id": b.trip_id,
                        "eta_seconds": st.eta_seconds,
                        "eta_label": st.eta_label.value,
                        "stops_away": st.stops_away,
                        "distance_along_m": st.distance_along_m,
                        "vehicle_no": b.vehicle_no,
                        "bus_type": b.bus_type.value,
                        "tags": b.tags,
                        "fix_age_seconds": b.fix_age_seconds,
                        "stale_fix": b.stale_fix,
                    }
                )

        for lst in by_stop.values():
            lst.sort(key=lambda x: x["eta_seconds"])

        self._by_vehicle = by_veh
        self._by_route_id = by_route
        self._arrivals_by_stop = by_stop
        self._grid_cells = grid_cells
        self._compact_by_veh = compact_by_veh
        self._compact_city_cache = None

    def _load_disk_snapshot(self) -> None:
        if not self.snapshot_path.exists():
            return
        try:
            with open(self.snapshot_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            saved_at = float(data["saved_at_epoch"])
            buses: list[Bus] = []
            for item in data.get("buses", []):
                b = Bus.model_validate(item)
                if not b.plate_formatted:
                    b.plate_formatted = format_registration_plate(b.vehicle_no)
                if b.route_no and looks_like_raw_id(b.route_no):
                    rno, rlong, _cands, _vdir = self.route_resolver.resolve(
                        working_id=b.route_no,
                        route_hint=None,
                        bus_type=b.bus_type,
                        db_store=self.db,
                    )
                    b.route_no = rno
                    if rlong and not b.route_long_name:
                        b.route_long_name = rlong
                if b.destination and looks_like_raw_id(b.destination):
                    b.destination = "Not available"
                buses.append(b)
            self._buses = buses
            self._rebuild_indexes(buses)
            self._last_good_epoch = saved_at
            self._last_poll_ok = False
            meta = data.get("meta") or {}
            self._matched_info = int(meta.get("matched_info", 0))
            self._matched_route = int(meta.get("matched_route", 0))
            self._matched_trip = int(meta.get("matched_trip", 0))
            self._out_of_service = int(
                meta.get("out_of_service", sum(1 for b in buses if not b.in_service))
            )
            self._active_source = str(meta.get("source") or "reclaim_primary")
            self._raw_distributions = meta.get("raw_distributions") or {}
            logger.info(
                "loaded_disk_snapshot count=%d age_s=%.1f",
                len(buses),
                max(0.0, time.time() - saved_at),
            )
        except Exception as exc:
            logger.warning("failed_to_load_disk_snapshot error=%s", exc)

    def _save_disk_snapshot(
        self, buses: list[Bus], saved_at_epoch: float, meta: dict[str, Any]
    ) -> None:
        self.snapshot_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.snapshot_path.with_suffix(".json.tmp")
        payload = {
            "saved_at_epoch": saved_at_epoch,
            "meta": meta,
            "buses": [b.model_dump(mode="json") for b in buses],
        }
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, separators=(",", ":"))
        os.replace(tmp, self.snapshot_path)

    async def _fetch_json(self, url: str) -> Any:
        if self._custom_fetcher is not None:
            return await self._custom_fetcher(url, self.timeout_seconds)
        if self._client is None:
            self._client = httpx.AsyncClient(
                timeout=httpx.Timeout(self.timeout_seconds),
                headers={
                    "User-Agent": "bmtc-live-tracker/0.3",
                    "Accept-Encoding": "gzip, deflate",
                },
                follow_redirects=True,
            )
        req_headers: dict[str, str] = {}
        if url in self._http_etag:
            req_headers["If-None-Match"] = self._http_etag[url]
        if url in self._http_last_modified:
            req_headers["If-Modified-Since"] = self._http_last_modified[url]
        resp = await self._client.get(url, headers=req_headers)
        if resp.status_code == 304 and url in self._http_body_cache:
            return self._http_body_cache[url]
        if resp.status_code == 429 or resp.status_code >= 500:
            self._dynamic_interval_s = max(self.poll_interval_seconds, 10.0)
            self._backoff_until_epoch = time.time() + self._dynamic_interval_s
            resp.raise_for_status()
        resp.raise_for_status()
        self._dynamic_interval_s = self.poll_interval_seconds
        etag = resp.headers.get("etag")
        last_mod = resp.headers.get("last-modified")
        if etag:
            self._http_etag[url] = etag
        if last_mod:
            self._http_last_modified[url] = last_mod
        parsed = resp.json()
        self._http_body_cache[url] = parsed
        return parsed

    async def _fetch_with_retry(self, url: str, attempts: int = 3) -> Any:
        last_exc: Exception | None = None
        for idx in range(attempts):
            try:
                return await self._fetch_json(url)
            except Exception as exc:
                last_exc = exc
                if idx + 1 >= attempts:
                    break
                delay = min(4.0, (0.4 * (2**idx)) + random.uniform(0.05, 0.25))
                await asyncio.sleep(delay)
        assert last_exc is not None
        raise last_exc

    async def _try_fallback_snapshot(
        self,
        info_raw: Any,
        tu_raw: Any,
        now_epoch: float,
    ) -> tuple[list[Bus], dict[str, Any]] | None:
        if not self.vehicle_positions_url:
            return None
        vp_raw = await self._fetch_with_retry(self.vehicle_positions_url, attempts=2)
        buses, meta = await asyncio.to_thread(
            parse_gtfs_rt_snapshot,
            vp_raw,
            info_raw,
            tu_raw,
            self.classifier,
            self.db_store,
            now_epoch=now_epoch,
            prev_fixes=self._prev_fixes,
            min_jitter_m=self.min_jitter_m,
            max_jump_mps=self.max_jump_mps,
            stale_fix_seconds=self.stale_fix_seconds,
            model_resolver=self.model_resolver,
            route_resolver=self.route_resolver,
        )
        if not buses:
            raise ValueError("GTFS-RT fallback returned 0 valid vehicles")
        return buses, meta

    async def poll_once(self) -> bool:
        """Poll primary feed, fail over to GTFS-RT if stale/unhealthy/failing, recover when healthy."""
        t0 = time.perf_counter()
        err_msg: str | None = None
        dropped = 0
        ok = False
        now_epoch = time.time()

        try:
            # Fetch info, trip_updates (if configured), and primary vehicles concurrently
            coros: list[Awaitable[Any]] = [
                self._fetch_with_retry(self.info_url, attempts=2),
                self._fetch_with_retry(self.vehicles_url, attempts=2),
            ]
            if self.trip_updates_url:
                coros.append(self._fetch_with_retry(self.trip_updates_url, attempts=2))
            results = await asyncio.gather(*coros, return_exceptions=True)

            info_res = results[0]
            vehicles_res = results[1]
            tu_res = results[2] if len(results) > 2 else None

            info_raw: Any = None
            if isinstance(info_res, Exception):
                logger.warning("vehicles_info_fetch_failed error=%s", info_res)
            else:
                info_raw = info_res

            tu_raw: Any = None
            if isinstance(tu_res, Exception):
                logger.warning("trip_updates_fetch_failed error=%s", tu_res)
            else:
                tu_raw = tu_res

            primary_reason: str | None = None
            buses: list[Bus] | None = None
            meta: dict[str, Any] | None = None

            try:
                if isinstance(vehicles_res, Exception):
                    raise vehicles_res
                vehicles_raw = vehicles_res
                p_buses, p_meta = await asyncio.to_thread(
                    parse_live_snapshot,
                    vehicles_raw,
                    info_raw,
                    tu_raw,
                    self.classifier,
                    self.db_store,
                    now_epoch=now_epoch,
                    prev_fixes=self._prev_fixes,
                    min_jitter_m=self.min_jitter_m,
                    max_jump_mps=self.max_jump_mps,
                    stale_fix_seconds=self.stale_fix_seconds,
                    model_resolver=self.model_resolver,
                    route_resolver=self.route_resolver,
                )
                feed_age_s = max(0.0, now_epoch - float(p_meta.get("feed_timestamp", now_epoch)))
                if not p_buses:
                    primary_reason = "primary_empty_snapshot"
                elif feed_age_s > self.source_stale_threshold_seconds:
                    primary_reason = f"primary_stale_{feed_age_s:.0f}s"
                elif len(p_buses) < self.source_min_healthy_buses and self.vehicle_positions_url:
                    # Only fail over for low bus count if secondary actually has a larger healthy set
                    try:
                        fb = await self._try_fallback_snapshot(info_raw, tu_raw, now_epoch)
                        if fb is not None and len(fb[0]) > len(p_buses):
                            buses, meta = fb
                            err_msg = f"failover_from_primary:low_count({len(p_buses)}<{len(fb[0])})"
                        else:
                            buses, meta = p_buses, p_meta
                    except Exception:
                        buses, meta = p_buses, p_meta
                else:
                    buses, meta = p_buses, p_meta
            except Exception as prim_exc:
                primary_reason = f"{type(prim_exc).__name__}: {prim_exc}"

            if buses is None:
                if self.vehicle_positions_url:
                    try:
                        fb = await self._try_fallback_snapshot(info_raw, tu_raw, now_epoch)
                        if fb is not None:
                            buses, meta = fb
                            err_msg = f"failover_from_primary:{primary_reason}"
                    except Exception as fb_exc:
                        raise RuntimeError(
                            f"primary({primary_reason}) + fallback({type(fb_exc).__name__}: {fb_exc})"
                        ) from fb_exc
                else:
                    raise RuntimeError(primary_reason or "primary_failed")

            assert buses is not None and meta is not None
            new_source = str(meta.get("source") or "reclaim_primary")
            if new_source != self._active_source:
                self._source_switches += 1
                logger.warning(
                    "live_source_switched from=%s to=%s reason=%s",
                    self._active_source,
                    new_source,
                    err_msg or "primary_recovered",
                )
            self._active_source = new_source

            dropped = meta["dropped"]
            self._buses = buses
            self._rebuild_indexes(buses)
            self._snapshot_version += 1
            self._last_good_epoch = now_epoch
            self._last_poll_ok = True
            self._last_error = err_msg
            self._consecutive_failures = 0
            self._bad_records_last = dropped
            self._bad_records_total += dropped
            self._matched_info = meta["matched_info"]
            self._matched_route = meta["matched_route"]
            self._matched_trip = meta["matched_trip"]
            self._out_of_service = meta["out_of_service"]
            self._raw_distributions = meta.get("raw_distributions") or {}
            ok = True

            if self._eta_logger is not None:
                await asyncio.to_thread(
                    self._eta_logger.record_poll, buses, self.db_store, now_epoch
                )

            try:
                await asyncio.to_thread(self._save_disk_snapshot, buses, now_epoch, meta)
            except Exception as disk_exc:
                logger.warning("snapshot_disk_write_failed error=%s", disk_exc)
        except Exception as exc:
            err_msg = f"{type(exc).__name__}: {exc}"
            self._last_poll_ok = False
            self._last_error = err_msg
            self._consecutive_failures += 1

        self._recent_poll_ok.append(ok)
        if len(self._recent_poll_ok) > 10:
            del self._recent_poll_ok[:-10]

        if self._history_logger is not None:
            await asyncio.to_thread(
                self._history_logger.record_poll,
                self._buses if ok else [],
                source=self._active_source,
                ok=ok,
                age_seconds=self.age_seconds(),
                error=err_msg,
                now_epoch=now_epoch,
            )

        if self._alert_manager is not None:
            recent_err_rate = (
                sum(1 for x in self._recent_poll_ok if not x) / len(self._recent_poll_ok)
                if self._recent_poll_ok
                else 0.0
            )
            await self._alert_manager.evaluate(
                age_seconds=self.age_seconds(),
                bus_count=max(0, len(self._buses) - self._out_of_service),
                consecutive_failures=self._consecutive_failures,
                recent_error_rate=recent_err_rate,
                data_dir=self.snapshot_path.parent,
                now_epoch=now_epoch,
            )

        duration_ms = (time.perf_counter() - t0) * 1000.0
        age = self.age_seconds()
        logger.info(
            "live_poll ok=%s source=%s count=%d in_service=%d dropped=%d route_match=%.1f%% duration_ms=%.1f age_s=%s error=%s",
            ok,
            self._active_source,
            len(self._buses),
            max(0, len(self._buses) - self._out_of_service),
            dropped,
            self.matched_route_pct(),
            duration_ms,
            f"{age:.1f}" if age is not None else "null",
            err_msg or "none",
        )
        if ok:
            old_ev = self._seq_event
            self._seq_event = asyncio.Event()
            old_ev.set()
        return ok

    def age_seconds(self) -> float | None:
        if self._last_good_epoch is None:
            return None
        return round(max(0.0, time.time() - self._last_good_epoch), 1)

    def is_stale(self) -> bool:
        age = self.age_seconds()
        if age is None:
            return True
        if not self._last_poll_ok:
            return True
        return age > max(45.0, self.poll_interval_seconds * 4.0)

    def matched_route_pct(self) -> float:
        n = len(self._buses)
        return round((self._matched_route / n) * 100.0, 1) if n else 0.0

    def matched_info_pct(self) -> float:
        n = len(self._buses)
        return round((self._matched_info / n) * 100.0, 1) if n else 0.0

    def matched_trip_pct(self) -> float:
        n = len(self._buses)
        return round((self._matched_trip / n) * 100.0, 1) if n else 0.0

    def bus_type_counts(self) -> dict[str, int]:
        counts = {bt.value: 0 for bt in BusType}
        for b in self._buses:
            counts[b.bus_type.value] = counts.get(b.bus_type.value, 0) + 1
        return counts

    def bus_model_counts(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        for b in self._buses:
            counts[b.model_id] = counts.get(b.model_id, 0) + 1
        return counts

    def unknown_model_share_pct(self) -> float:
        n = len(self._buses)
        if not n:
            return 0.0
        unk = sum(
            1
            for b in self._buses
            if b.bus_type == BusType.UNKNOWN or not b.model_id
        )
        return round((unk / n) * 100.0, 2)

    def get_snapshot(
        self,
        bbox: tuple[float, float, float, float] | None = None,
        include_out_of_service: bool = False,
        *,
        types: list[str] | None = None,
        route: str | None = None,
        depot: str | None = None,
        selected_vehicle: str | None = None,
    ) -> dict[str, Any]:
        sel_upper = selected_vehicle.strip().upper() if selected_vehicle else None
        base_buses: list[Bus] = []
        for b in self._buses:
            is_sel = bool(sel_upper and b.vehicle_no.upper() == sel_upper)
            if not is_sel:
                if b.fix_age_seconds > self.hide_fix_seconds:
                    continue
                if not include_out_of_service and not b.in_service:
                    continue
            base_buses.append(b)

        if bbox is not None:
            min_lon, min_lat, max_lon, max_lat = bbox
            in_view = [
                b
                for b in base_buses
                if (sel_upper and b.vehicle_no.upper() == sel_upper)
                or (min_lon <= b.lon <= max_lon and min_lat <= b.lat <= max_lat)
            ]
        else:
            in_view = base_buses

        filter_counts = _compute_filter_counts(in_view)
        depots = sorted({b.depot for b in in_view if b.depot})

        filtered = in_view
        if types:
            norm_tokens = [tok.strip().lower() for tok in types if tok.strip()]
            if norm_tokens and "all" not in norm_tokens:
                filtered = [
                    b
                    for b in filtered
                    if any(_bus_matches_filter_token(b, tok) for tok in norm_tokens)
                ]
        if route and route.strip():
            rq = route.strip().lower()
            filtered = [
                b
                for b in filtered
                if b.route_no and rq in b.route_no.lower()
            ]
        if depot and depot.strip():
            dq = depot.strip().lower()
            filtered = [
                b
                for b in filtered
                if b.depot and dq == b.depot.lower()
            ]

        # Keep /api/live compact (omit stop timelines, redundant metadata, and null fields)
        serialized = [
            {
                **b.model_dump(
                    mode="json",
                    exclude={
                        "upcoming_stops",
                        "route_long_name",
                        "next_stop_name",
                        "next_stop_id",
                        "nearest_stop_id",
                        "nearest_stop_sequence",
                        "eta_status",
                        "operator",
                        "fix_timestamp",
                    },
                    exclude_none=True,
                ),
                "last_update": b.updated_at,
            }
            for b in filtered
        ]
        return {
            "buses": serialized,
            "count": len(serialized),
            "total_count": len(self._buses),
            "in_service_count": max(0, len(self._buses) - self._out_of_service),
            "filter_counts": filter_counts,
            "depots": depots,
            "source": self._active_source,
            "stale": self.is_stale(),
            "age_seconds": self.age_seconds(),
            "updated_at": _iso_utc(self._last_good_epoch)
            if self._last_good_epoch is not None
            else None,
            "credit": self._source_credit,
        }

    def get_bus(
        self, vehicle_no: str, db_store: GTFSStore | None = None
    ) -> dict[str, Any] | None:
        bus = self._by_vehicle.get(vehicle_no.strip().upper())
        if bus is None:
            return None
        also_all: list[dict[str, Any]] = []
        if bus.route_id or (bus.route_no and bus.route_no != "Route not in timetable"):
            pool = (
                self._by_route_id.get(bus.route_id.split("~", 1)[0], [])
                if bus.route_id
                else [
                    b
                    for b in self._buses
                    if b.route_no and bus.route_no and b.route_no == bus.route_no
                ]
            )
            for other in pool:
                if other.vehicle_no == bus.vehicle_no or not other.in_service:
                    continue
                eta_min = (
                    max(0, int(round(other.next_stop_eta_seconds / 60)))
                    if other.next_stop_eta_seconds is not None
                    else None
                )
                also_all.append(
                    {
                        "vehicle_no": other.vehicle_no,
                        "plate_formatted": other.plate_formatted or other.vehicle_no,
                        "destination": other.destination or "Not available",
                        "eta_minutes": eta_min,
                        "eta_label": other.eta_label.value if other.eta_label else None,
                        "direction_id": other.direction_id,
                    }
                )
            also_all.sort(
                key=lambda x: (x["eta_minutes"] is None, x["eta_minutes"] or 9999, x["vehicle_no"])
            )

        workings: list[dict[str, Any]] = []
        store = db_store or getattr(self, "db", None)
        bus_out = bus.model_dump(mode="json")
        if not bus_out.get("plate_formatted"):
            bus_out["plate_formatted"] = format_registration_plate(bus.vehicle_no)
        if store is not None and (bus.route_id or (bus.route_no and bus.route_no != "Route not in timetable")):
            workings = store.get_route_workings(bus.route_id, bus.route_no)

        return {
            "bus": bus_out,
            "also_on_route": also_all[:12],
            "also_on_route_count": len(also_all),
            "workings_on_service": workings,
            "stale": self.is_stale(),
            "age_seconds": self.age_seconds(),
        }

    def search_vehicles(self, query: str, limit: int = 6) -> list[dict[str, Any]]:
        q = query.strip().upper()
        if len(q) < 2:
            return []
        matches = []
        for veh, bus in self._by_vehicle.items():
            if q in veh:
                matches.append(
                    {
                        "vehicle_no": bus.vehicle_no,
                        "route_no": bus.route_no,
                        "route_id": bus.route_id,
                        "bus_type": bus.bus_type.value,
                        "destination": bus.destination,
                        "fix_age_seconds": bus.fix_age_seconds,
                        "in_service": bus.in_service,
                        "lat": bus.lat,
                        "lon": bus.lon,
                    }
                )
        matches.sort(key=lambda m: (0 if m["vehicle_no"].startswith(q) else 1, m["vehicle_no"]))
        return matches[:limit]

    def get_route_live_counts(self) -> dict[str, int]:
        return {rid: sum(1 for b in lst if b.in_service) for rid, lst in self._by_route_id.items()}

    def get_stop_live_summary(self, stop_id: str) -> tuple[int, int | None]:
        arr = self._arrivals_by_stop.get(stop_id)
        if not arr:
            return 0, None
        return len(arr), int(arr[0]["eta_seconds"])

    def get_buses_for_route(
        self, route_id: str, include_out_of_service: bool = False
    ) -> dict[str, Any]:
        base = route_id.split("~", 1)[0]
        buses = [
            b
            for b in self._by_route_id.get(base, [])
            if b.fix_age_seconds <= self.hide_fix_seconds
        ]
        if not include_out_of_service:
            buses = [b for b in buses if b.in_service]

        bunching_pairs: list[dict[str, Any]] = []
        bunched_vehicles: set[str] = set()
        for i in range(len(buses)):
            for j in range(i + 1, len(buses)):
                b1, b2 = buses[i], buses[j]
                if not b1.in_service or not b2.in_service:
                    continue
                if b1.direction_id != b2.direction_id:
                    continue
                dist_m = haversine_m(b1.lat, b1.lon, b2.lat, b2.lon)
                if dist_m <= 400.0:
                    bunching_pairs.append(
                        {
                            "direction_id": b1.direction_id,
                            "vehicles": [b1.vehicle_no, b2.vehicle_no],
                            "distance_m": int(round(dist_m)),
                        }
                    )
                    bunched_vehicles.add(b1.vehicle_no)
                    bunched_vehicles.add(b2.vehicle_no)

        bus_positions = [
            {
                "vehicle_no": b.vehicle_no,
                "direction_id": b.direction_id,
                "nearest_stop_id": b.nearest_stop_id,
                "nearest_stop_sequence": b.nearest_stop_sequence,
                "next_stop_id": b.next_stop_id,
                "next_stop_sequence": b.upcoming_stops[0].stop_sequence
                if b.upcoming_stops
                else None,
                "next_stop_eta_seconds": b.next_stop_eta_seconds,
                "eta_label": b.eta_label.value if b.eta_label else None,
                "bus_type": b.bus_type.value,
                "stale_fix": b.stale_fix,
                "fix_age_seconds": b.fix_age_seconds,
                "bunched": b.vehicle_no in bunched_vehicles,
            }
            for b in buses
        ]

        return {
            "route_id": base,
            "buses": [b.model_dump(mode="json") for b in buses],
            "count": len(buses),
            "bunching_pairs": bunching_pairs,
            "bus_positions": bus_positions,
            "stale": self.is_stale(),
            "age_seconds": self.age_seconds(),
        }

    def get_debug_flags(self) -> dict[str, Any]:
        """Return observed raw feed value counts for BusType auditing."""
        return {
            "bus_count": len(self._buses),
            "matched_info_pct": self.matched_info_pct(),
            "matched_route_pct": self.matched_route_pct(),
            "matched_trip_pct": self.matched_trip_pct(),
            "distributions": self._raw_distributions,
            "by_type": self.bus_type_counts(),
        }

    def get_live_arrivals_for_stop(self, stop_id: str) -> list[dict[str, Any]]:
        return list(self._arrivals_by_stop.get(stop_id, []))

    def is_poller_alive(self, *, poller_enabled: bool = True) -> bool:
        if not poller_enabled:
            return True
        if self._task is None:
            return False
        if self._task.done():
            return False
        return True

    def health_info(self, *, poller_enabled: bool = True) -> dict[str, Any]:
        return {
            "poller_alive": self.is_poller_alive(poller_enabled=poller_enabled),
            "live_source": self._active_source,
            "source_switches": self._source_switches,
            "live_age_seconds": self.age_seconds(),
            "live_count": len(self._buses),
            "in_service_count": max(0, len(self._buses) - self._out_of_service),
            "out_of_service_count": self._out_of_service,
            "live_stale": self.is_stale(),
            "matched_route_pct": self.matched_route_pct(),
            "matched_info_pct": self.matched_info_pct(),
            "matched_trip_pct": self.matched_trip_pct(),
            "bad_records_last": self._bad_records_last,
            "bad_records_total": self._bad_records_total,
            "consecutive_failures": self._consecutive_failures,
            "last_error": self._last_error,
            "uptime_seconds": round(max(0.0, time.time() - self._started_epoch), 1),
        }

    def get_compact_city_snapshot(
        self,
        *,
        cells: list[str] | None = None,
        bbox: tuple[float, float, float, float] | None = None,
        include_out_of_service: bool = False,
    ) -> dict[str, Any]:
        """Compact tuple-array snapshot indexed by 0.02-deg spatial grid (<100 KB gzipped citywide)."""
        if cells is None and bbox is None and not include_out_of_service:
            cached = self._compact_city_cache
            if cached is not None and cached[0] == self._snapshot_version:
                return cached[1]

        pool: list[Bus]
        if cells:
            pool = []
            for cid in cells:
                pool.extend(self._grid_cells.get(cid, ()))
        elif bbox is not None:
            min_lon, min_lat, max_lon, max_lat = bbox
            gx0 = int(math.floor(min_lon / 0.02))
            gx1 = int(math.floor(max_lon / 0.02))
            gy0 = int(math.floor(min_lat / 0.02))
            gy1 = int(math.floor(max_lat / 0.02))
            pool = []
            for gx in range(gx0, gx1 + 1):
                for gy in range(gy0, gy1 + 1):
                    for b in self._grid_cells.get(f"{gx}:{gy}", ()):
                        if min_lon <= b.lon <= max_lon and min_lat <= b.lat <= max_lat:
                            pool.append(b)
        else:
            pool = self._buses

        rnos: list[str] = []
        rno_idx: dict[str, int] = {}
        rids: list[str] = []
        rid_idx: dict[str, int] = {}
        models_tbl: list[str] = []
        model_idx: dict[str, int] = {}
        tkeys: list[str] = []
        tkey_idx: dict[str, int] = {}
        rows: list[list[Any]] = []
        filtered_buses: list[Bus] = []
        max_ts = 0
        for b in pool:
            if b.fix_age_seconds > self.hide_fix_seconds:
                continue
            if not include_out_of_service and not b.in_service:
                continue
            filtered_buses.append(b)
            raw_r = self._compact_by_veh.get(b.vehicle_no.upper()) or self._to_compact_row(b)
            ts_val = int(raw_r[8] or 0)
            if ts_val > max_ts:
                max_ts = ts_val
            rno_s = str(raw_r[1] or "")
            if rno_s not in rno_idx:
                rno_idx[rno_s] = len(rnos)
                rnos.append(rno_s)
            tk = str(raw_r[6] or "ordinary")
            if tk not in tkey_idx:
                tkey_idx[tk] = len(tkeys)
                tkeys.append(tk)
            rid_s = str(raw_r[9] or "")
            if rid_s not in rid_idx:
                rid_idx[rid_s] = len(rids)
                rids.append(rid_s)
            mod_s = str(raw_r[10] or "")
            if mod_s not in model_idx:
                model_idx[mod_s] = len(models_tbl)
                models_tbl.append(mod_s)
            rows.append([
                raw_r[0],
                rno_idx[rno_s],
                int(round((float(raw_r[2]) - 12.0) * 10000)),
                int(round((float(raw_r[3]) - 77.0) * 10000)),
                raw_r[4],
                raw_r[5],
                tkey_idx[tk],
                raw_r[7],
                ts_val,
                rid_idx[rid_s],
                model_idx[mod_s],
            ])

        ts_base = max_ts if max_ts > 0 else int(time.time())
        for r in rows:
            r[8] = int(r[8]) - ts_base if int(r[8]) > 0 else 0
        rows.sort(key=lambda r: (r[2] // 200, r[3] // 200, r[0]))

        payload = {
            "v": 2,
            "seq": self._snapshot_version,
            "source": self._active_source,
            "stale": self.is_stale(),
            "age_s": self.age_seconds(),
            "total": len(self._buses),
            "ts_base": ts_base,
            "ll_scale": 10000,
            "rnos": rnos,
            "tkeys": tkeys,
            "rids": rids,
            "models": models_tbl,
            "counts": _compute_filter_counts(filtered_buses),
            "rows": rows,
        }
        if cells is None and bbox is None and not include_out_of_service:
            raw_b = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            import gzip as _gz

            self._compact_city_cache = (
                self._snapshot_version,
                payload,
                raw_b,
                _gz.compress(raw_b, compresslevel=6),
            )
        return payload

    def get_compact_city_bytes(self) -> tuple[bytes, bytes]:
        self.get_compact_city_snapshot()
        assert self._compact_city_cache is not None
        return self._compact_city_cache[2], self._compact_city_cache[3]

    def compute_cell_delta(
        self,
        prev_rows: dict[str, list[Any]],
        *,
        cells: list[str] | None = None,
        include_out_of_service: bool = False,
    ) -> tuple[dict[str, Any], dict[str, list[Any]]]:
        """Compute minimal delta (upsert/remove) inside subscribed grid cells."""
        snap = self.get_compact_city_snapshot(
            cells=cells, include_out_of_service=include_out_of_service
        )
        rnos = snap.get("rnos") or []
        tkeys = snap.get("tkeys") or []
        rids = snap.get("rids") or []
        models_tbl = snap.get("models") or []
        ts_base = int(snap.get("ts_base") or 0)
        cur_rows = {r[0]: r for r in snap["rows"]}
        upsert = [r for veh, r in cur_rows.items() if prev_rows.get(veh) != r]
        remove = [veh for veh in prev_rows if veh not in cur_rows]
        delta = {
            "v": 2,
            "seq": self._snapshot_version,
            "source": snap["source"],
            "stale": snap["stale"],
            "age_s": snap["age_s"],
            "total": snap["total"],
            "ts_base": ts_base,
            "ll_scale": snap.get("ll_scale", 10000),
            "rnos": rnos,
            "tkeys": tkeys,
            "rids": rids,
            "models": models_tbl,
            "counts": snap["counts"],
            "upsert": upsert,
            "remove": remove,
        }
        return delta, cur_rows

    async def wait_next_seq(self, last_seq: int, timeout_s: float = 15.0) -> bool:
        if self._snapshot_version != last_seq:
            return True
        try:
            await asyncio.wait_for(self._seq_event.wait(), timeout=timeout_s)
            return True
        except asyncio.TimeoutError:
            return False

    async def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            await self.poll_once()
            wait_s = max(self.poll_interval_seconds, self._dynamic_interval_s)
            try:
                await asyncio.wait_for(self._stop_event.wait(), timeout=wait_s)
            except asyncio.TimeoutError:
                continue

    async def ensure_fresh(self) -> bool:
        """Fetch live snapshot on-demand for serverless mode when cache is missing or stale."""
        now = time.time()
        if (
            self._last_good_epoch is not None
            and (now - self._last_good_epoch) < self.poll_interval_seconds
        ):
            return True
        async with self._poll_lock:
            now_inner = time.time()
            if (
                self._last_good_epoch is not None
                and (now_inner - self._last_good_epoch) < self.poll_interval_seconds
            ):
                return True
            return await self.poll_once()

    async def start(self) -> None:
        if self._task is not None:
            return
        self._stop_event.clear()
        self._task = asyncio.create_task(self._run_loop(), name="live-feed-poller")

    async def stop(self) -> None:
        self._stop_event.set()
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
        if self._client is not None:
            await self._client.aclose()
            self._client = None
