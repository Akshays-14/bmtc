"""Fast server-side RAPTOR-style journey planner over precomputed SQLite pattern tables."""

from __future__ import annotations

from array import array
from bisect import bisect_left
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import logging
import math
import time
from typing import Any, TYPE_CHECKING

from backend.db import DatabaseStore, format_sec_hhmm, haversine_m
from backend.models import BusTypeClassifier

if TYPE_CHECKING:
    from backend.live_poller import LiveFeedPoller

logger = logging.getLogger("bmtc.planner")

_IST = timezone(timedelta(hours=5, minutes=30))
_WALK_SPEED_MPS = 1.25  # ~4.5 km/h
_MIN_SAME_STOP_TRANSFER_S = 60
_MIN_WALK_TRANSFER_S = 120
_CELL_DEG = 0.005  # ~550m grid cells at Bengaluru latitude


@dataclass(slots=True)
class _TripRec:
    trip_id: str
    service_id: str
    start_sec: int
    arr_secs: array
    dep_secs: array


@dataclass(slots=True)
class _PatternRec:
    pattern_id: int
    route_id: str
    route_short_name: str
    direction_id: int
    stop_idxs: array
    trips: list[_TripRec]
    bus_type: str
    is_ac: bool


class JourneyPlanner:
    """In-memory RAPTOR-style planner loaded from precomputed SQLite planner_* tables."""

    def __init__(
        self,
        db_store: DatabaseStore,
        classifier: BusTypeClassifier,
        max_walk_m: float = 600.0,
        max_transfer_wait_s: int = 1800,
        timeout_s: float = 1.2,
    ) -> None:
        self.db_store = db_store
        self.classifier = classifier
        self.max_walk_m = max_walk_m
        self.max_transfer_wait_s = max_transfer_wait_s
        self.timeout_s = timeout_s

        self._loaded_mtime: float | None = None
        self._stop_lats: list[float] = []
        self._stop_lons: list[float] = []
        self._grid: dict[tuple[int, int], list[int]] = {}
        self._patterns: list[_PatternRec] = []
        self._stop_patterns: list[list[tuple[int, int]]] = []
        self._xfer_neighbors: list[list[tuple[int, float]] | None] = []

    def _load_from_binary(self, bin_path: Path) -> None:
        import struct
        import zlib

        t0 = time.perf_counter()
        self.db_store._ensure_caches()
        mtime = bin_path.stat().st_mtime
        raw = zlib.decompress(bin_path.read_bytes())
        off = 8  # "BMTCPLAN"
        n_stops = struct.unpack_from("<I", raw, off)[0]
        off += 4
        stop_lats = [0.0] * n_stops
        stop_lons = [0.0] * n_stops
        grid: dict[tuple[int, int], list[int]] = {}
        for idx in range(n_stops):
            lat, lon = struct.unpack_from("<ff", raw, off)
            off += 8
            stop_lats[idx] = float(lat)
            stop_lons[idx] = float(lon)
            cell = (int(math.floor(lat / _CELL_DEG)), int(math.floor(lon / _CELL_DEG)))
            grid.setdefault(cell, []).append(idx)

        xfer_neighbors: list[list[tuple[int, float]] | None] = [[] for _ in range(n_stops)]
        for idx in range(n_stops):
            cnt = raw[off]
            off += 1
            lst: list[tuple[int, float]] = []
            for _ in range(cnt):
                j, dm = struct.unpack_from("<HH", raw, off)
                off += 4
                if float(dm) <= self.max_walk_m:
                    lst.append((j, float(dm)))
            xfer_neighbors[idx] = lst

        stop_patterns: list[list[tuple[int, int]]] = [[] for _ in range(n_stops)]
        n_pats = struct.unpack_from("<I", raw, off)[0]
        off += 4
        patterns: list[_PatternRec] = []
        cal_list = getattr(self.db_store, "_calendar", [])
        routes_list = getattr(self.db_store, "_routes", [])
        for pidx in range(n_pats):
            ridx, n_s, did, is_ac = struct.unpack_from("<IHBB", raw, off)
            off += 8
            s_tup = struct.unpack_from(f"<{n_s}H", raw, off)
            off += 2 * n_s
            s_arr = array("i", s_tup)
            rmeta = routes_list[ridx] if 0 <= ridx < len(routes_list) else {}
            patterns.append(
                _PatternRec(
                    pattern_id=pidx + 1,
                    route_id=rmeta.get("route_id", str(ridx)),
                    route_short_name=rmeta.get("route_short_name", str(ridx)),
                    direction_id=did,
                    stop_idxs=s_arr,
                    trips=[],
                    bus_type=rmeta.get("bus_type", "ordinary"),
                    is_ac=bool(is_ac),
                )
            )
            for pos, sidx in enumerate(s_tup):
                if 0 <= sidx < n_stops:
                    stop_patterns[sidx].append((pidx, pos))

        n_trips = struct.unpack_from("<I", raw, off)[0]
        off += 4
        for tidx in range(n_trips):
            pidx, cidx, start_sec, n_d = struct.unpack_from("<HBiH", raw, off)
            off += 9
            deltas = struct.unpack_from(f"<{n_d}H", raw, off)
            off += 2 * n_d
            if pidx >= len(patterns):
                continue
            cur = start_sec
            cum = array("i")
            for d in deltas:
                cur += d
                cum.append(cur)
            svc_id = cal_list[cidx]["service_id"] if 0 <= cidx < len(cal_list) else "days:1111111"
            patterns[pidx].trips.append(
                _TripRec(
                    trip_id=f"p{pidx}_{tidx}",
                    service_id=svc_id,
                    start_sec=start_sec,
                    arr_secs=cum,
                    dep_secs=cum,
                )
            )

        self._stop_lats = stop_lats
        self._stop_lons = stop_lons
        self._grid = grid
        self._patterns = patterns
        self._stop_patterns = stop_patterns
        self._xfer_neighbors = xfer_neighbors
        self._loaded_mtime = mtime
        logger.info(
            "planner_loaded_binary stops=%d patterns=%d trips=%d elapsed_ms=%.1f",
            n_stops,
            len(patterns),
            n_trips,
            (time.perf_counter() - t0) * 1000.0,
        )

    def ensure_loaded(self) -> None:
        bin_getter = getattr(self.db_store, "get_planner_binary_path", None)
        if callable(bin_getter):
            bin_path = bin_getter()
            if bin_path.exists():
                mtime = bin_path.stat().st_mtime
                if self._loaded_mtime == mtime and self._patterns:
                    return
                self._load_from_binary(bin_path)
                return
        if not self.db_store.db_path.exists():
            return
        mtime = self.db_store.db_path.stat().st_mtime
        if self._loaded_mtime == mtime and self._patterns:
            return

        t0 = time.perf_counter()
        self.db_store._ensure_caches()
        stops = self.db_store._stop_by_idx or []
        n_stops = len(stops)
        stop_lats = [0.0] * n_stops
        stop_lons = [0.0] * n_stops
        grid: dict[tuple[int, int], list[int]] = {}

        for s in stops:
            idx = s["stop_idx"]
            lat = s["lat"]
            lon = s["lon"]
            stop_lats[idx] = lat
            stop_lons[idx] = lon
            cell = (int(math.floor(lat / _CELL_DEG)), int(math.floor(lon / _CELL_DEG)))
            grid.setdefault(cell, []).append(idx)

        stop_patterns: list[list[tuple[int, int]]] = [[] for _ in range(n_stops)]
        patterns: list[_PatternRec] = []
        pid_to_pidx: dict[int, int] = {}

        with self.db_store.connect() as conn:
            p_rows = conn.execute(
                "SELECT pattern_id, route_id, direction_id, stop_idxs_blob FROM planner_patterns ORDER BY pattern_id"
            ).fetchall()
            for r in p_rows:
                pid = int(r["pattern_id"])
                rid = r["route_id"]
                rmeta = self.db_store.get_route_meta(rid)
                short_name = rmeta["route_short_name"] if rmeta else rid
                rdesc = rmeta.get("route_desc", "") if rmeta else ""
                btype = self.classifier.infer_route_bus_type(short_name, rdesc).value
                is_ac = btype in ("vajra", "vayu_vajra", "ac_volvo")
                s_arr = array("i")
                s_arr.frombytes(r["stop_idxs_blob"])
                pidx = len(patterns)
                pid_to_pidx[pid] = pidx
                patterns.append(
                    _PatternRec(
                        pattern_id=pid,
                        route_id=rid,
                        route_short_name=short_name,
                        direction_id=int(r["direction_id"]),
                        stop_idxs=s_arr,
                        trips=[],
                        bus_type=btype,
                        is_ac=is_ac,
                    )
                )
                for pos, sidx in enumerate(s_arr):
                    if 0 <= sidx < n_stops:
                        stop_patterns[sidx].append((pidx, pos))

            t_rows = conn.execute(
                "SELECT trip_id, pattern_id, service_id, start_sec, arr_secs_blob, dep_secs_blob FROM planner_trips ORDER BY pattern_id, start_sec"
            ).fetchall()
            for r in t_rows:
                pidx = pid_to_pidx.get(int(r["pattern_id"]))
                if pidx is None:
                    continue
                arr_a = array("i")
                arr_a.frombytes(r["arr_secs_blob"])
                dep_a = array("i")
                dep_a.frombytes(r["dep_secs_blob"])
                patterns[pidx].trips.append(
                    _TripRec(
                        trip_id=r["trip_id"],
                        service_id=r["service_id"],
                        start_sec=int(r["start_sec"]),
                        arr_secs=arr_a,
                        dep_secs=dep_a,
                    )
                )

        self._stop_lats = stop_lats
        self._stop_lons = stop_lons
        self._grid = grid
        self._patterns = patterns
        self._stop_patterns = stop_patterns
        self._xfer_neighbors = [None] * n_stops
        self._loaded_mtime = mtime
        logger.info(
            "planner_loaded stops=%d patterns=%d elapsed_ms=%.1f",
            n_stops,
            len(patterns),
            (time.perf_counter() - t0) * 1000.0,
        )

    def _stops_within_radius(
        self, lat: float, lon: float, radius_m: float
    ) -> list[tuple[int, float]]:
        cx = int(math.floor(lat / _CELL_DEG))
        cy = int(math.floor(lon / _CELL_DEG))
        span = max(1, int(math.ceil(radius_m / 450.0)))
        found: list[tuple[int, float]] = []
        for dx in range(-span, span + 1):
            for dy in range(-span, span + 1):
                for sidx in self._grid.get((cx + dx, cy + dy), ()):
                    d = haversine_m(lat, lon, self._stop_lats[sidx], self._stop_lons[sidx])
                    if d <= radius_m:
                        found.append((sidx, d))
        found.sort(key=lambda x: x[1])
        return found

    def _resolve_endpoint(self, raw: str) -> tuple[float, float, int | None]:
        val = raw.strip()
        if "," in val:
            parts = val.split(",", 1)
            lat = float(parts[0].strip())
            lon = float(parts[1].strip())
            return lat, lon, None
        st = self.db_store.get_stop(val)
        if st is not None:
            return st["lat"], st["lon"], st["stop_idx"]
        # Fallback: resolve stop name or verified hub alias cleanly (Section D.5)
        hits = self.db_store.search(val, limit=1).get("stops") or []
        if hits:
            h = hits[0]
            s_obj = self.db_store.get_stop(h["stop_id"])
            if s_obj:
                return s_obj["lat"], s_obj["lon"], s_obj["stop_idx"]
        raise KeyError(f"Unknown stop or coordinate: {raw}")

    @staticmethod
    def _pattern_allowed(
        pat: _PatternRec,
        ac_only: bool,
        non_ac_only: bool,
        avoid_types: set[str] | None,
    ) -> bool:
        if ac_only and not pat.is_ac:
            return False
        if non_ac_only and pat.is_ac:
            return False
        if avoid_types and pat.bus_type in avoid_types:
            return False
        return True

    def _find_next_trips(
        self,
        pat: _PatternRec,
        board_pos: int,
        min_dep_sec: int,
        max_dep_sec: int,
        active_svcs: set[str],
        limit: int = 3,
    ) -> list[_TripRec]:
        trips = pat.trips
        out: list[_TripRec] = []
        if not trips:
            return out
        lo = bisect_left(trips, min_dep_sec - 5400, key=lambda t: t.start_sec)
        for idx in range(max(0, lo), len(trips)):
            tr = trips[idx]
            if tr.start_sec > max_dep_sec:
                break
            if active_svcs and tr.service_id not in active_svcs:
                continue
            if board_pos >= len(tr.dep_secs):
                continue
            dep = tr.dep_secs[board_pos]
            if min_dep_sec <= dep <= max_dep_sec:
                out.append(tr)
                if len(out) >= limit:
                    break
        return out

    def _find_trip(
        self,
        pat: _PatternRec,
        board_pos: int,
        min_dep_sec: int,
        max_dep_sec: int,
        active_svcs: set[str],
    ) -> _TripRec | None:
        trips = pat.trips
        if not trips:
            return None
        # Binary search rough starting point (start_sec <= dep_sec[board_pos])
        lo = bisect_left(trips, min_dep_sec - 5400, key=lambda t: t.start_sec)
        for idx in range(max(0, lo), len(trips)):
            tr = trips[idx]
            if tr.start_sec > max_dep_sec:
                break
            if active_svcs and tr.service_id not in active_svcs:
                continue
            if board_pos >= len(tr.dep_secs):
                continue
            dep = tr.dep_secs[board_pos]
            if dep >= min_dep_sec and dep <= max_dep_sec:
                return tr
        return None

    def direct_routes(
        self,
        from_ref: str,
        to_ref: str,
        when_dt: datetime | None = None,
        max_walk_m: float | None = None,
        live_poller: LiveFeedPoller | None = None,
    ) -> dict[str, Any]:
        """Fast shortcut returning direct routes A -> B with next departures & live ETAs."""
        t0 = time.perf_counter()
        self.ensure_loaded()
        from_lat, from_lon, from_sidx = self._resolve_endpoint(from_ref)
        to_lat, to_lon, to_sidx = self._resolve_endpoint(to_ref)
        eff_walk_m = max(100.0, min(1200.0, float(max_walk_m or self.max_walk_m)))
        now_ist = (when_dt or datetime.now(_IST)).astimezone(_IST)
        target_sec = now_ist.hour * 3600 + now_ist.minute * 60 + now_ist.second
        active_svcs = self.db_store.get_active_service_ids(now_ist.date())

        origin_stops = [
            (s, d) for s, d in self._stops_within_radius(from_lat, from_lon, eff_walk_m) if self._stop_patterns[s]
        ][:16]
        dest_stops = [
            (s, d) for s, d in self._stops_within_radius(to_lat, to_lon, eff_walk_m) if self._stop_patterns[s]
        ][:18]
        if from_sidx is not None and self._stop_patterns[from_sidx] and all(s != from_sidx for s, _ in origin_stops):
            origin_stops.insert(0, (from_sidx, 0.0))
        if to_sidx is not None and self._stop_patterns[to_sidx] and all(s != to_sidx for s, _ in dest_stops):
            dest_stops.insert(0, (to_sidx, 0.0))
        dest_walk_map = {sidx: dist for sidx, dist in dest_stops}

        by_route: dict[tuple[str, int], dict[str, Any]] = {}
        for o_sidx, o_walk_m in origin_stops:
            o_walk_s = int(round(o_walk_m / _WALK_SPEED_MPS))
            min_board_s = target_sec + o_walk_s
            for pidx, b_pos in self._stop_patterns[o_sidx]:
                pat = self._patterns[pidx]
                best_hit = None
                for a_pos in range(b_pos + 1, len(pat.stop_idxs)):
                    dw = dest_walk_map.get(pat.stop_idxs[a_pos])
                    if dw is not None:
                        best_hit = (a_pos, pat.stop_idxs[a_pos], dw)
                        break
                if best_hit is None:
                    continue
                a_pos, a_sidx, d_walk_m = best_hit
                trips = self._find_next_trips(pat, b_pos, min_board_s, target_sec + 7200, active_svcs, limit=3)
                if not trips:
                    continue
                tr0 = trips[0]
                if a_pos >= len(tr0.arr_secs):
                    continue
                key = (pat.route_short_name, pat.direction_id)
                total_walk = round(o_walk_m + d_walk_m)
                arr_s = tr0.arr_secs[a_pos]
                if key not in by_route or (arr_s, total_walk) < (by_route[key]["_arr"], by_route[key]["walk_m"]):
                    b_stop = self.db_store.get_stop_by_idx(o_sidx) or {}
                    a_stop = self.db_store.get_stop_by_idx(a_sidx) or {}
                    rmeta = self.db_store.get_route_meta(pat.route_id) or {}
                    chips = []
                    for tr in trips:
                        dep = tr.dep_secs[b_pos]
                        chips.append({
                            "depart_time": format_sec_hhmm(dep),
                            "offset_min": max(0, round((dep - target_sec) / 60)),
                            "eta_label": "SCHEDULED",
                        })
                    live_eta = None
                    if live_poller is not None and b_stop.get("stop_id"):
                        for arr in live_poller.get_live_arrivals_for_stop(b_stop["stop_id"]):
                            if arr.get("route_no") == pat.route_short_name:
                                live_eta = {
                                    "vehicle_no": arr["vehicle_no"],
                                    "eta_seconds": arr["eta_seconds"],
                                    "eta_label": arr["eta_label"],
                                }
                                break
                    by_route[key] = {
                        "_arr": arr_s,
                        "route_id": pat.route_id,
                        "route_no": pat.route_short_name,
                        "route_long_name": rmeta.get("route_long_name", ""),
                        "bus_type": pat.bus_type,
                        "direction_id": pat.direction_id,
                        "board_stop": {"stop_id": b_stop.get("stop_id"), "stop_name": b_stop.get("stop_name"), "stop_name_kn": b_stop.get("stop_name_kn")},
                        "alight_stop": {"stop_id": a_stop.get("stop_id"), "stop_name": a_stop.get("stop_name"), "stop_name_kn": a_stop.get("stop_name_kn")},
                        "num_stops": a_pos - b_pos,
                        "walk_m": total_walk,
                        "duration_min": max(1, round((arr_s - tr0.dep_secs[b_pos]) / 60)),
                        "next_departures": chips,
                        "live_eta": live_eta,
                    }

        out_list = sorted(by_route.values(), key=lambda x: (x["_arr"], x["walk_m"]))
        for item in out_list:
            item.pop("_arr", None)
        return {
            "routes": out_list[:12],
            "count": min(12, len(out_list)),
            "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1),
        }

    def plan(
        self,
        from_ref: str,
        to_ref: str,
        when_dt: datetime | None = None,
        arrive_by: bool = False,
        max_results: int = 8,
        live_poller: LiveFeedPoller | None = None,
        *,
        sort_by: str = "fastest",
        ac_only: bool = False,
        non_ac_only: bool = False,
        avoid_types: set[str] | None = None,
        max_walk_m: float | None = None,
        max_transfers: int = 1,
        walk_speed_mps: float = _WALK_SPEED_MPS,
        min_transfer_s: int | None = None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        self.ensure_loaded()

        from_lat, from_lon, from_sidx = self._resolve_endpoint(from_ref)
        to_lat, to_lon, to_sidx = self._resolve_endpoint(to_ref)
        eff_walk_m = max(100.0, min(1500.0, float(max_walk_m if max_walk_m is not None else self.max_walk_m)))
        eff_walk_speed = max(0.6, min(2.2, float(walk_speed_mps)))
        eff_max_transfers = max(0, min(2, int(max_transfers)))

        now_ist = (when_dt or datetime.now(_IST)).astimezone(_IST)
        target_sec = now_ist.hour * 3600 + now_ist.minute * 60 + now_ist.second
        active_svcs = self.db_store.get_active_service_ids(now_ist.date())

        # If arrive_by=True, search departures up to 2.5 hours before target_sec
        search_start_sec = max(0, target_sec - 9000) if arrive_by else target_sec
        search_end_sec = target_sec if arrive_by else (target_sec + 7200)

        origin_stops = [
            (s, d)
            for s, d in self._stops_within_radius(from_lat, from_lon, eff_walk_m)
            if self._stop_patterns[s]
        ][:18]
        dest_stops = [
            (s, d)
            for s, d in self._stops_within_radius(to_lat, to_lon, eff_walk_m)
            if self._stop_patterns[s]
        ][:20]

        if from_sidx is not None and self._stop_patterns[from_sidx] and all(s != from_sidx for s, _ in origin_stops):
            origin_stops.insert(0, (from_sidx, 0.0))
        if to_sidx is not None and self._stop_patterns[to_sidx] and all(s != to_sidx for s, _ in dest_stops):
            dest_stops.insert(0, (to_sidx, 0.0))

        dest_walk_map = {sidx: dist for sidx, dist in dest_stops}

        if not origin_stops or not dest_walk_map:
            return {
                "options": [],
                "timed_out": False,
                "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 1),
                "note": "No BMTC bus stops found within walking distance of origin or destination.",
            }

        straight_od_m = haversine_m(from_lat, from_lon, to_lat, to_lon)
        timed_out = False

        # Track earliest arrival at each stop from Round 1 (for 1-transfer expansion)
        # stop_idx -> (arr_sec, pat_idx, board_pos, board_sidx, trip_rec, origin_walk_m, alight_pos)
        best_r1_by_stop: dict[int, tuple[int, int, int, int, _TripRec, float, int]] = {}
        direct_by_key: dict[str, dict[str, Any]] = {}

        # Round 1: Direct trips
        for o_sidx, o_walk_m in origin_stops:
            if time.perf_counter() - t0 > self.timeout_s:
                timed_out = True
                break
            o_walk_s = int(round(o_walk_m / eff_walk_speed))
            earliest_board_s = search_start_sec + o_walk_s

            for pidx, b_pos in self._stop_patterns[o_sidx]:
                pat = self._patterns[pidx]
                if not self._pattern_allowed(pat, ac_only, non_ac_only, avoid_types):
                    continue
                tr = self._find_trip(
                    pat, b_pos, earliest_board_s, search_end_sec, active_svcs
                )
                if tr is None:
                    continue
                dep_s = tr.dep_secs[b_pos]

                # Scan forward stops along this pattern
                for a_pos in range(b_pos + 1, len(pat.stop_idxs)):
                    a_sidx = pat.stop_idxs[a_pos]
                    if a_pos >= len(tr.arr_secs):
                        break
                    arr_s = tr.arr_secs[a_pos]

                    # Record best arrival at intermediate stop for potential 1-transfer
                    prev_best = best_r1_by_stop.get(a_sidx)
                    if prev_best is None or arr_s < prev_best[0]:
                        best_r1_by_stop[a_sidx] = (
                            arr_s,
                            pidx,
                            b_pos,
                            o_sidx,
                            tr,
                            o_walk_m,
                            a_pos,
                        )

                    # Check if a_sidx reaches destination
                    d_walk_m = dest_walk_map.get(a_sidx)
                    if d_walk_m is not None:
                        leg_dist_m = haversine_m(
                            self._stop_lats[o_sidx],
                            self._stop_lons[o_sidx],
                            self._stop_lats[a_sidx],
                            self._stop_lons[a_sidx],
                        )
                        if leg_dist_m >= 1500.0 and (arr_s - dep_s) < int(leg_dist_m / 15.3):
                            continue
                        d_walk_s = int(round(d_walk_m / eff_walk_speed))
                        final_arr_s = arr_s + d_walk_s
                        if arrive_by and final_arr_s > target_sec:
                            continue
                        route_key = f"{pat.route_short_name}:{pat.direction_id}"
                        total_walk = round(o_walk_m + d_walk_m)
                        prev_d = direct_by_key.get(route_key)
                        if prev_d is None or (final_arr_s, total_walk) < (
                            prev_d["arrive_sec"],
                            prev_d["walk_m"],
                        ):
                            direct_by_key[route_key] = {
                                "transfers": 0,
                                "depart_sec": dep_s - o_walk_s,
                                "arrive_sec": final_arr_s,
                                "walk_m": total_walk,
                                "legs": [
                                    {
                                        "pidx": pidx,
                                        "trip": tr,
                                        "board_pos": b_pos,
                                        "alight_pos": a_pos,
                                        "board_sidx": o_sidx,
                                        "alight_sidx": a_sidx,
                                        "dep_sec": dep_s,
                                        "arr_sec": arr_s,
                                    }
                                ],
                                "origin_walk_m": round(o_walk_m),
                                "dest_walk_m": round(d_walk_m),
                                "transfer_walk_m": 0,
                            }

        direct_candidates = list(direct_by_key.values())
        best_direct_cutoff = (
            min(c["arrive_sec"] for c in direct_candidates) + 900
            if len(direct_candidates) >= 3
            else None
        )

        # Round 2: True RAPTOR-style 1-transfer scan over ALL Round-1 reached stops -> dest_patterns
        transfer_candidates: list[dict[str, Any]] = []
        if (
            eff_max_transfers >= 1
            and not timed_out
            and best_r1_by_stop
            and len(direct_candidates) < max_results
        ):
            xfer_ready: dict[int, list[tuple[int, int, int, float, int, int, int, _TripRec, float, int]]] = {}
            xfer_radius = min(450.0, eff_walk_m)

            for mid_sidx, (mid_arr_s, p1_idx, b1_pos, o_sidx, tr1, o_walk_m, a1_pos) in best_r1_by_stop.items():
                if best_direct_cutoff is not None and mid_arr_s > best_direct_cutoff:
                    continue
                if time.perf_counter() - t0 > self.timeout_s:
                    timed_out = True
                    break
                mid_dist_to_dest = haversine_m(
                    self._stop_lats[mid_sidx], self._stop_lons[mid_sidx], to_lat, to_lon
                )
                mid_dist_from_orig = haversine_m(
                    from_lat, from_lon, self._stop_lats[mid_sidx], self._stop_lons[mid_sidx]
                )
                if mid_dist_to_dest > straight_od_m + 3500.0 or mid_dist_from_orig > straight_od_m + 3500.0:
                    continue

                nearby = self._xfer_neighbors[mid_sidx]
                if nearby is None:
                    nearby = [
                        (s, d)
                        for s, d in self._stops_within_radius(
                            self._stop_lats[mid_sidx], self._stop_lons[mid_sidx], xfer_radius
                        )
                        if self._stop_patterns[s]
                    ][:8]
                    if self._stop_patterns[mid_sidx] and all(s != mid_sidx for s, _ in nearby):
                        nearby.insert(0, (mid_sidx, 0.0))
                    self._xfer_neighbors[mid_sidx] = nearby

                for b2_sidx, xfer_walk_m in nearby:
                    if xfer_walk_m > eff_walk_m:
                        continue
                    xfer_walk_s = int(round(xfer_walk_m / eff_walk_speed))
                    ready_s = mid_arr_s + xfer_walk_s
                    bucket = xfer_ready.setdefault(b2_sidx, [])
                    entry = (ready_s, mid_sidx, mid_arr_s, xfer_walk_m, p1_idx, b1_pos, o_sidx, tr1, o_walk_m, a1_pos)
                    if len(bucket) < 4:
                        bucket.append(entry)
                        bucket.sort(key=lambda x: x[0])
                    elif ready_s < bucket[-1][0]:
                        bucket[-1] = entry
                        bucket.sort(key=lambda x: x[0])

            # Collect all patterns reaching any destination stop
            dest_patterns: dict[int, list[tuple[int, float]]] = {}
            for d_sidx, d_walk_m in dest_walk_map.items():
                for pidx, a_pos in self._stop_patterns[d_sidx]:
                    if not self._pattern_allowed(self._patterns[pidx], ac_only, non_ac_only, avoid_types):
                        continue
                    dest_patterns.setdefault(pidx, []).append((a_pos, d_walk_m))

            for p2_idx, dest_hits in dest_patterns.items():
                if time.perf_counter() - t0 > self.timeout_s:
                    timed_out = True
                    break
                pat2 = self._patterns[p2_idx]
                max_a2_pos = max(a_pos for a_pos, _ in dest_hits)

                for b2_pos in range(0, max_a2_pos):
                    b2_sidx = pat2.stop_idxs[b2_pos]
                    ready_list = xfer_ready.get(b2_sidx)
                    if not ready_list:
                        continue
                    valid_dests = [(a2_pos, dw_m) for a2_pos, dw_m in dest_hits if a2_pos > b2_pos]
                    if not valid_dests:
                        continue

                    for (ready_s, mid_sidx, mid_arr_s, xfer_walk_m, p1_idx, b1_pos, o_sidx, tr1, o_walk_m, a1_pos) in ready_list:
                        pat1 = self._patterns[p1_idx]
                        if pat2.route_short_name == pat1.route_short_name:
                            continue
                        default_min_wait = _MIN_SAME_STOP_TRANSFER_S if b2_sidx == mid_sidx else _MIN_WALK_TRANSFER_S
                        min_wait = max(default_min_wait, min_transfer_s) if min_transfer_s is not None else default_min_wait
                        min_dep2 = ready_s + min_wait
                        max_dep2 = ready_s + self.max_transfer_wait_s

                        tr2 = self._find_trip(pat2, b2_pos, min_dep2, max_dep2, active_svcs)
                        if tr2 is None:
                            continue
                        dep2_s = tr2.dep_secs[b2_pos]
                        wait_s = dep2_s - ready_s
                        if wait_s < min_wait or wait_s > self.max_transfer_wait_s:
                            continue

                        for a2_pos, d_walk_m in valid_dests:
                            if a2_pos >= len(tr2.arr_secs):
                                continue
                            a2_sidx = pat2.stop_idxs[a2_pos]
                            if a2_sidx == o_sidx:
                                continue
                            arr2_s = tr2.arr_secs[a2_pos]
                            d_walk_s = int(round(d_walk_m / eff_walk_speed))
                            final_arr_s = arr2_s + d_walk_s
                            if arrive_by and final_arr_s > target_sec:
                                continue

                            o_walk_s = int(round(o_walk_m / eff_walk_speed))
                            transfer_candidates.append(
                                {
                                    "transfers": 1,
                                    "depart_sec": tr1.dep_secs[b1_pos] - o_walk_s,
                                    "arrive_sec": final_arr_s,
                                    "walk_m": round(o_walk_m + xfer_walk_m + d_walk_m),
                                    "legs": [
                                        {
                                            "pidx": p1_idx,
                                            "trip": tr1,
                                            "board_pos": b1_pos,
                                            "alight_pos": a1_pos,
                                            "board_sidx": o_sidx,
                                            "alight_sidx": mid_sidx,
                                            "dep_sec": tr1.dep_secs[b1_pos],
                                            "arr_sec": mid_arr_s,
                                        },
                                        {
                                            "pidx": p2_idx,
                                            "trip": tr2,
                                            "board_pos": b2_pos,
                                            "alight_pos": a2_pos,
                                            "board_sidx": b2_sidx,
                                            "alight_sidx": a2_sidx,
                                            "dep_sec": dep2_s,
                                            "arr_sec": arr2_s,
                                        },
                                    ],
                                    "origin_walk_m": round(o_walk_m),
                                    "dest_walk_m": round(d_walk_m),
                                    "transfer_walk_m": round(xfer_walk_m),
                                }
                            )

        # Deduplicate by route sequence (keep best arrival/walk per route pair)
        best_by_sig: dict[tuple[str, ...], dict[str, Any]] = {}
        for cand in direct_candidates + transfer_candidates:
            sig = tuple(self._patterns[leg["pidx"]].route_short_name for leg in cand["legs"])
            prev = best_by_sig.get(sig)
            rank = (cand["arrive_sec"], cand["transfers"], cand["walk_m"])
            if prev is None or rank < (prev["arrive_sec"], prev["transfers"], prev["walk_m"]):
                best_by_sig[sig] = cand

        # Prune dominated options
        pool = sorted(
            best_by_sig.values(),
            key=lambda c: (c["arrive_sec"], c["transfers"], c["walk_m"]),
        )
        non_dominated: list[dict[str, Any]] = []
        for cand in pool:
            dominated = False
            for kept in non_dominated:
                if (
                    kept["arrive_sec"] <= cand["arrive_sec"]
                    and kept["transfers"] <= cand["transfers"]
                    and kept["walk_m"] <= cand["walk_m"] + 40
                    and kept["depart_sec"] >= cand["depart_sec"]
                ):
                    dominated = True
                    break
            if not dominated:
                non_dominated.append(cand)

        best_direct_arr = min(
            (c["arrive_sec"] for c in non_dominated if c["transfers"] == 0),
            default=None,
        )

        def sort_key(c: dict[str, Any]) -> tuple[int, int, int, int]:
            if sort_by == "fewest_transfers":
                return (c["transfers"], c["arrive_sec"], c["walk_m"], c["depart_sec"])
            if sort_by == "least_walk":
                return (c["walk_m"], c["transfers"], c["arrive_sec"], c["depart_sec"])
            if c["transfers"] == 0:
                group = 0
            elif best_direct_arr is not None and c["arrive_sec"] + 600 < best_direct_arr:
                group = 0
            else:
                group = 1
            return (group, c["arrive_sec"], c["transfers"], c["walk_m"])

        non_dominated.sort(key=sort_key)
        top_cands = non_dominated[:max_results]

        # Build rich response objects (stops, polyline coords, fares, live ETA & next departures)
        options = [
            self._serialize_option(cand, live_poller, active_svcs, target_sec, eff_walk_speed)
            for cand in top_cands
        ]
        elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)

        note = None
        if timed_out:
            note = "Search time limit reached; showing best itineraries found so far."
        elif eff_max_transfers >= 2 and not any(o["transfers"] == 2 for o in options):
            note = "1-transfer & direct routes covered fastest connections within time budget; 2-transfer omitted where slower."

        return {
            "from": {"lat": from_lat, "lon": from_lon, "stop_id": self.db_store.get_stop_by_idx(from_sidx)["stop_id"] if from_sidx is not None else None},
            "to": {"lat": to_lat, "lon": to_lon, "stop_id": self.db_store.get_stop_by_idx(to_sidx)["stop_id"] if to_sidx is not None else None},
            "depart_query_time": format_sec_hhmm(search_start_sec),
            "arrive_by": arrive_by,
            "sort_by": sort_by,
            "options": options,
            "timed_out": timed_out,
            "elapsed_ms": elapsed_ms,
            "note": note,
        }

    def _serialize_option(
        self,
        cand: dict[str, Any],
        live_poller: LiveFeedPoller | None,
        active_svcs: set[str],
        target_sec: int,
        walk_speed_mps: float,
    ) -> dict[str, Any]:
        legs_out: list[dict[str, Any]] = []
        total_fare = 0.0
        any_approx_fare = False
        first_leg_label = "SCHEDULED"
        live_shift_s = 0

        for leg_idx, leg in enumerate(cand["legs"]):
            pat = self._patterns[leg["pidx"]]
            rmeta = self.db_store.get_route_meta(pat.route_id) or {}
            b_stop = self.db_store.get_stop_by_idx(leg["board_sidx"]) or {}
            a_stop = self.db_store.get_stop_by_idx(leg["alight_sidx"]) or {}
            bus_type = self.classifier.infer_route_bus_type(
                pat.route_short_name, rmeta.get("route_desc", "")
            )

            fare_res = self.db_store.calculate_fare(
                b_stop["stop_id"],
                a_stop["stop_id"],
                service=rmeta.get("service_category", "ordinary"),
                route_id=pat.route_id,
            )
            total_fare += fare_res["price"]
            if fare_res["approximate"]:
                any_approx_fare = True

            # Polyline segment from board_pos to alight_pos stop coordinates
            coords: list[list[float]] = []
            for p in range(leg["board_pos"], leg["alight_pos"] + 1):
                s_idx = pat.stop_idxs[p]
                coords.append([round(self._stop_lons[s_idx], 5), round(self._stop_lats[s_idx], 5)])

            live_eta = None
            next_departures: list[dict[str, Any]] = []
            leg_dep_s = leg["dep_sec"]
            leg_arr_s = leg["arr_sec"]
            leg_label = "SCHEDULED"
            live_matches_count = 0

            if live_poller is not None and not live_poller.is_stale():
                arrivals = live_poller.get_live_arrivals_for_stop(b_stop["stop_id"])
                for arr in arrivals:
                    if arr.get("route_no") != pat.route_short_name:
                        continue
                    eta_s = int(arr["eta_seconds"])
                    if not (0 <= eta_s <= 3600):
                        continue
                    live_matches_count += 1
                    chip = {
                        "offset_min": max(0, round(eta_s / 60)),
                        "depart_time": format_sec_hhmm(target_sec + eta_s),
                        "eta_label": str(arr["eta_label"]),
                        "eta_seconds": eta_s,
                        "vehicle_no": arr["vehicle_no"],
                    }
                    if len(next_departures) < 3:
                        next_departures.append(chip)
                    if live_eta is None and leg_idx == 0:
                        live_eta = {
                            "vehicle_no": arr["vehicle_no"],
                            "eta_seconds": eta_s,
                            "eta_label": str(arr["eta_label"]),
                        }
                        leg_label = str(arr["eta_label"])
                        first_leg_label = leg_label
                        live_dep_s = target_sec + eta_s
                        o_walk_s = int(round(cand["origin_walk_m"] / walk_speed_mps))
                        if live_dep_s >= target_sec + o_walk_s and abs(live_dep_s - leg_dep_s) <= 900:
                            live_shift_s = live_dep_s - leg_dep_s
                            leg_dep_s = live_dep_s
                            leg_arr_s = leg_arr_s + live_shift_s
                    elif live_eta is None:
                        live_eta = {
                            "vehicle_no": arr["vehicle_no"],
                            "eta_seconds": eta_s,
                            "eta_label": str(arr["eta_label"]),
                        }
                        leg_label = str(arr["eta_label"])
                    if len(next_departures) >= 3:
                        break

            if len(next_departures) < 3:
                next_trips = self._find_next_trips(
                    pat,
                    leg["board_pos"],
                    leg["dep_sec"] + 60,
                    leg["dep_sec"] + 7200,
                    active_svcs,
                    limit=3,
                )
                for ntr in next_trips:
                    ndep = ntr.dep_secs[leg["board_pos"]]
                    next_departures.append(
                        {
                            "offset_min": max(1, round((ndep - target_sec) / 60)),
                            "depart_time": format_sec_hhmm(ndep),
                            "eta_label": "SCHEDULED",
                        }
                    )
                    if len(next_departures) >= 3:
                        break

            if live_matches_count >= 2:
                rel_hint = f"Live GPS tracked ({live_matches_count} approaching)"
            elif live_matches_count == 1:
                rel_hint = "Live GPS tracked (1 bus approaching)"
            elif live_poller is not None and live_poller.is_stale():
                rel_hint = "Live feed delayed — schedule shown"
            else:
                rel_hint = "Timetable only — no approaching live bus"

            legs_out.append(
                {
                    "route_id": pat.route_id,
                    "route_no": pat.route_short_name,
                    "route_long_name": rmeta.get("route_long_name", ""),
                    "direction_id": pat.direction_id,
                    "bus_type": bus_type.value,
                    "board_stop": {
                        "stop_id": b_stop["stop_id"],
                        "stop_name": b_stop["stop_name"],
                        "stop_name_kn": b_stop.get("stop_name_kn"),
                        "lat": b_stop["lat"],
                        "lon": b_stop["lon"],
                    },
                    "alight_stop": {
                        "stop_id": a_stop["stop_id"],
                        "stop_name": a_stop["stop_name"],
                        "stop_name_kn": a_stop.get("stop_name_kn"),
                        "lat": a_stop["lat"],
                        "lon": a_stop["lon"],
                    },
                    "num_stops": leg["alight_pos"] - leg["board_pos"],
                    "depart_time": format_sec_hhmm(leg_dep_s),
                    "arrive_time": format_sec_hhmm(leg_arr_s),
                    "duration_min": max(1, round((leg_arr_s - leg_dep_s) / 60)),
                    "eta_label": leg_label,
                    "reliability_hint": rel_hint,
                    "fare": fare_res,
                    "live_eta": live_eta,
                    "next_departures": next_departures,
                    "coordinates": coords,
                }
            )

        opt_dep_s = cand["depart_sec"] + live_shift_s
        opt_arr_s = cand["arrive_sec"] + live_shift_s
        if len(cand["legs"]) > 1 and live_shift_s > 0:
            opt_arr_s = cand["arrive_sec"]

        # Build "If you miss it" backups from first leg board/alight corridor
        backups = self._build_option_backups(
            cand=cand,
            legs_out=legs_out,
            live_poller=live_poller,
            active_svcs=active_svcs,
            target_sec=target_sec,
        )

        return {
            "transfers": cand["transfers"],
            "depart_time": format_sec_hhmm(opt_dep_s),
            "arrive_time": format_sec_hhmm(opt_arr_s),
            "duration_min": max(1, round((opt_arr_s - opt_dep_s) / 60)),
            "walk_m": cand["walk_m"],
            "origin_walk_m": cand["origin_walk_m"],
            "transfer_walk_m": cand["transfer_walk_m"],
            "dest_walk_m": cand["dest_walk_m"],
            "eta_label": first_leg_label,
            "delay_seconds": max(0, live_shift_s),
            "fare": {
                "price": round(total_fare, 2),
                "currency": "INR",
                "approximate": any_approx_fare,
            },
            "legs": legs_out,
            "backups": backups,
        }

    def _build_option_backups(
        self,
        *,
        cand: dict[str, Any],
        legs_out: list[dict[str, Any]],
        live_poller: LiveFeedPoller | None,
        active_svcs: set[str],
        target_sec: int,
    ) -> list[dict[str, Any]]:
        if not cand["legs"] or not legs_out:
            return []
        backups: list[dict[str, Any]] = []
        leg0 = cand["legs"][0]
        leg0_out = legs_out[0]
        b_sidx = leg0["board_sidx"]
        a_sidx = leg0["alight_sidx"]
        pat0 = self._patterns[leg0["pidx"]]

        # 1) Next departure on the exact same route
        next_chips = leg0_out.get("next_departures") or []
        if len(next_chips) >= 2:
            c2 = next_chips[1]
            backups.append(
                {
                    "kind": "same_route_next",
                    "route_no": pat0.route_short_name,
                    "route_id": pat0.route_id,
                    "stop_name": leg0_out["board_stop"]["stop_name"],
                    "depart_time": c2["depart_time"],
                    "eta_seconds": c2.get("eta_seconds"),
                    "eta_label": c2.get("eta_label", "SCHEDULED"),
                    "extra_walk_m": 0,
                    "summary": f"Next {pat0.route_short_name} from same stop",
                }
            )

        # 2) Alternative routes serving the exact same board -> alight stop pair
        seen_routes = {pat0.route_short_name}
        a_pos_by_pidx = {pidx: a_pos for pidx, a_pos in self._stop_patterns[a_sidx]}
        for pidx2, b_pos2 in self._stop_patterns[b_sidx]:
            a_pos2 = a_pos_by_pidx.get(pidx2)
            if a_pos2 is None or a_pos2 <= b_pos2:
                continue
            pat2 = self._patterns[pidx2]
            if pat2.route_short_name in seen_routes:
                continue
            tr2 = self._find_trip(pat2, b_pos2, target_sec + 60, target_sec + 2700, active_svcs)
            if tr2 is None:
                continue
            seen_routes.add(pat2.route_short_name)
            backups.append(
                {
                    "kind": "alt_route_same_stop",
                    "route_no": pat2.route_short_name,
                    "route_id": pat2.route_id,
                    "stop_name": leg0_out["board_stop"]["stop_name"],
                    "depart_time": format_sec_hhmm(tr2.dep_secs[b_pos2]),
                    "eta_seconds": max(60, tr2.dep_secs[b_pos2] - target_sec),
                    "eta_label": "SCHEDULED",
                    "extra_walk_m": 0,
                    "summary": f"Alt route {pat2.route_short_name} from same stop",
                }
            )
            if len(backups) >= 3:
                break

        # 3) Nearby stop alternative (<= 550m walk) reaching destination stop or same corridor earlier
        nearby_stops = self._stops_within_radius(
            self._stop_lats[b_sidx], self._stop_lons[b_sidx], 550.0
        )
        for nb_sidx, nb_walk_m in nearby_stops[:6]:
            if nb_sidx == b_sidx or nb_walk_m < 20:
                continue
            nb_stop = self.db_store.get_stop_by_idx(nb_sidx)
            if not nb_stop:
                continue
            for pidx3, b_pos3 in self._stop_patterns[nb_sidx]:
                a_pos3 = a_pos_by_pidx.get(pidx3)
                if a_pos3 is None or a_pos3 <= b_pos3:
                    continue
                pat3 = self._patterns[pidx3]
                if pat3.route_short_name in seen_routes:
                    continue
                tr3 = self._find_trip(
                    pat3,
                    b_pos3,
                    target_sec + int(round(nb_walk_m / 1.2)),
                    target_sec + 2400,
                    active_svcs,
                )
                if tr3 is None:
                    continue
                seen_routes.add(pat3.route_short_name)
                backups.append(
                    {
                        "kind": "nearby_stop_alt",
                        "route_no": pat3.route_short_name,
                        "route_id": pat3.route_id,
                        "stop_name": nb_stop["stop_name"],
                        "depart_time": format_sec_hhmm(tr3.dep_secs[b_pos3]),
                        "eta_seconds": max(60, tr3.dep_secs[b_pos3] - target_sec),
                        "eta_label": "SCHEDULED",
                        "extra_walk_m": int(round(nb_walk_m)),
                        "summary": f"{pat3.route_short_name} from {nb_stop['stop_name']} (+{int(round(nb_walk_m))}m walk)",
                    }
                )
                break
            if len(backups) >= 4:
                break

        return backups[:4]
