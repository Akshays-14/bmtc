"""SQLite-free in-memory read store over compact prebuilt api/_data/*.bin.zlib artifacts."""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
from difflib import SequenceMatcher
import json
import math
from pathlib import Path
import struct
import threading
from typing import Any
import zlib

from backend.db import (
    _TOKEN_RE,
    _bounded_edit_distance,
    _clean_stop_query,
    _norm,
    _trigrams,
    format_sec_hhmm,
    haversine_m,
    service_category_for_route,
)
from backend.models import looks_like_raw_id, sanitize_route_desc, sanitize_stop_name

_IST = timezone(timedelta(hours=5, minutes=30))


class StaticDataStore:
    """Fast serverless-friendly GTFS store backed by api/_data/*.bin.zlib."""

    def __init__(
        self,
        api_data_dir: Path,
        fares_fallback_path: Path | None = None,
        holidays: frozenset[str] = frozenset(),
        aliases_path: Path | None = None,
    ) -> None:
        self.data_dir = api_data_dir
        self.db_path = api_data_dir / "core.bin.zlib"  # Compatibility attribute for cache checks
        self.holidays = holidays
        self.fares_fallback_path = fares_fallback_path
        self.aliases_path = aliases_path

        self._lock = threading.Lock()
        self._stops_mtime: float = 0.0
        self._loaded = False

        self._meta: dict[str, Any] = {}
        self._stats: dict[str, Any] = {}
        self._fare_chart: dict[str, Any] = {}
        self._alias_lookup: dict[str, list[tuple[str, str, int]]] = {}
        self._stop_by_id: dict[str, dict[str, Any]] = {}
        self._stop_by_idx: list[dict[str, Any]] = []
        self._stop_rows: list[tuple[str, int, str, str, str, str, float, float]] = []
        self._stop_trigram_idx: dict[str, list[int]] = {}
        self._stops_geojson_bytes: bytes = b""

        self._routes: list[dict[str, Any]] = []
        self._route_by_id: dict[str, dict[str, Any]] = {}
        self._route_by_short: dict[str, list[dict[str, Any]]] = {}
        self._route_ids_by_short: dict[str, list[str]] = {}
        self._route_ids_by_norm: dict[str, list[str]] = {}
        self._route_rows: list[tuple[str, int, str, str, str, str, str]] = []
        self._variants_by_route: dict[str, list[dict[str, Any]]] = {}
        self._stop_routes: list[list[list[int]]] = []
        self._calendar: list[dict[str, Any]] = []
        self._cal_by_id: dict[str, int] = {}

        # Lazy-loaded heavy binary maps
        self._fares_loaded = False
        self._fare_prices: list[int] = []
        self._fare_routes: dict[int, tuple[dict[int, int], int, memoryview]] = {}
        self._fare_raw_buf: bytes = b""

        self._shapes_loaded = False
        self._shapes: dict[str, list[list[float]]] = {}

        self._tt_loaded = False
        self._tt_patterns: list[tuple[int, int, list[int]]] = []  # (route_idx, direction_id, stop_idxs)
        self._tt_trips: list[tuple[int, int, int, list[int]]] = []  # (pidx, cal_idx, start_sec, cum_dep_secs)
        self._tt_stop_patterns: list[list[tuple[int, int]]] = []  # stop_idx -> [(pidx, pos)]
        self._tt_route_dir_patterns: dict[tuple[int, int], list[int]] = {}

    def health_check(self) -> bool:
        return self.db_path.exists()

    def close_connections(self) -> None:
        return None

    def _ensure_caches(self) -> None:
        if self._loaded:
            return
        with self._lock:
            if self._loaded:
                return
            if not self.db_path.exists():
                return
            self._stops_mtime = self.db_path.stat().st_mtime
            meta_p = self.data_dir / "meta.json"
            if meta_p.exists():
                self._meta = json.loads(meta_p.read_text(encoding="utf-8"))

            core = json.loads(zlib.decompress(self.db_path.read_bytes()).decode("utf-8"))
            self._stats = core.get("stats") or {}
            self._fare_chart = core.get("fare_chart") or {}
            if not self._fare_chart and self.fares_fallback_path and self.fares_fallback_path.exists():
                self._fare_chart = json.loads(self.fares_fallback_path.read_text(encoding="utf-8"))
            self._calendar = core.get("calendar") or []
            self._cal_by_id = {c["service_id"]: i for i, c in enumerate(self._calendar)}
            self._stop_routes = core.get("stop_routes") or []

            aliases_cfg = core.get("aliases") or {}
            alias_map: dict[str, list[tuple[str, str, int]]] = {}
            for grp in aliases_cfg.get("aliases", []):
                targets = [str(x).lower() for x in grp.get("stop_name_matches", []) if x]
                hint = str(grp.get("area_hint") or "")
                for kw in grp.get("keywords", []):
                    k = str(kw).strip().lower()
                    kn = _norm(k)
                    for idx_t, t_low in enumerate(targets):
                        if k:
                            alias_map.setdefault(k, []).append((t_low, hint, idx_t))
                        if kn and kn != k:
                            alias_map.setdefault(kn, []).append((t_low, hint, idx_t))
            self._alias_lookup = alias_map

            stops = core.get("stops") or []
            self._stop_by_idx = stops
            self._stop_by_id = {s["stop_id"]: s for s in stops}
            stop_rows: list[tuple[str, int, str, str, str, str, float, float]] = []
            tri_idx: dict[str, list[int]] = {}
            features: list[dict[str, Any]] = []
            for s in stops:
                sid = s["stop_id"]
                sidx = int(s["stop_idx"])
                sname = s["stop_name"]
                sname_kn = s.get("stop_name_kn") or ""
                snorm = _norm(sname)
                lat = float(s["lat"])
                lon = float(s["lon"])
                stop_rows.append((sid, sidx, "", sname, sname_kn, snorm, lat, lon))
                for tg in _trigrams(snorm):
                    tri_idx.setdefault(tg, []).append(sidx)
                props: dict[str, Any] = {"id": sid, "name": sname, "rc": int(s.get("route_count", 0))}
                if sname_kn:
                    props["name_kn"] = sname_kn
                features.append(
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [lon, lat]},
                        "properties": props,
                    }
                )
            self._stop_rows = stop_rows
            self._stop_trigram_idx = tri_idx
            self._stops_geojson_bytes = json.dumps(
                {"type": "FeatureCollection", "features": features},
                separators=(",", ":"),
                ensure_ascii=False,
            ).encode("utf-8")

            routes = core.get("routes") or []
            self._routes = routes
            self._route_by_id = {r["route_id"]: r for r in routes}
            by_short: dict[str, list[dict[str, Any]]] = {}
            ids_by_short: dict[str, list[str]] = {}
            ids_by_norm: dict[str, list[str]] = {}
            route_rows: list[tuple[str, int, str, str, str, str, str]] = []
            for r in routes:
                short_name = r["route_short_name"]
                by_short.setdefault(short_name, []).append(r)
                ids_by_short.setdefault(short_name.upper(), []).append(r["route_id"])
                ns = _norm(short_name)
                if ns:
                    ids_by_norm.setdefault(ns, []).append(r["route_id"])
                route_rows.append(
                    (
                        r["route_id"],
                        int(r["route_idx"]),
                        short_name,
                        r["route_long_name"] or "",
                        r.get("route_long_name_kn") or "",
                        r.get("route_desc") or "",
                        ns,
                    )
                )
            self._route_by_short = by_short
            self._route_ids_by_short = ids_by_short
            self._route_ids_by_norm = ids_by_norm
            self._route_rows = route_rows

            variants_by_route: dict[str, list[dict[str, Any]]] = {}
            for v in core.get("variants") or []:
                variants_by_route.setdefault(v["route_id"], []).append(v)
            self._variants_by_route = variants_by_route
            self._loaded = True

    def _ensure_fares(self) -> None:
        if self._fares_loaded:
            return
        self._ensure_caches()
        with self._lock:
            if self._fares_loaded:
                return
            fpath = self.data_dir / "fares.bin.zlib"
            if not fpath.exists():
                self._fares_loaded = True
                return
            raw = zlib.decompress(fpath.read_bytes())
            self._fare_raw_buf = raw
            mv = memoryview(raw)
            off = 8
            n_p = struct.unpack_from("<H", raw, off)[0]
            off += 2
            self._fare_prices = list(struct.unpack_from(f"<{n_p}H", raw, off))
            off += 2 * n_p
            n_r = struct.unpack_from("<I", raw, off)[0]
            off += 4
            routes_map: dict[int, tuple[dict[int, int], int, memoryview]] = {}
            for _ in range(n_r):
                ridx, n = struct.unpack_from("<HH", raw, off)
                off += 4
                stops_u = struct.unpack_from(f"<{n}H", raw, off)
                off += 2 * n
                mat_view = mv[off : off + n * n]
                off += n * n
                routes_map[ridx] = ({s: i for i, s in enumerate(stops_u)}, n, mat_view)
            self._fare_routes = routes_map
            self._fares_loaded = True

    def _ensure_shapes(self) -> None:
        if self._shapes_loaded:
            return
        with self._lock:
            if self._shapes_loaded:
                return
            spath = self.data_dir / "shapes.bin.zlib"
            if not spath.exists():
                self._shapes_loaded = True
                return
            raw = zlib.decompress(spath.read_bytes())
            off = 8
            count = struct.unpack_from("<I", raw, off)[0]
            off += 4
            out: dict[str, list[list[float]]] = {}
            for _ in range(count):
                slen, n_pts = struct.unpack_from("<BH", raw, off)
                off += 3
                shid = raw[off : off + slen].decode("utf-8")
                off += slen
                coords: list[list[float]] = []
                for _ in range(n_pts):
                    lon_i, lat_i = struct.unpack_from("<ii", raw, off)
                    off += 8
                    coords.append([lon_i / 1e5, lat_i / 1e5])
                out[shid] = coords
            self._shapes = out
            self._shapes_loaded = True

    def _ensure_timetable_index(self) -> None:
        if self._tt_loaded:
            return
        self._ensure_caches()
        with self._lock:
            if self._tt_loaded:
                return
            ppath = self.data_dir / "planner.bin.zlib"
            if not ppath.exists():
                self._tt_loaded = True
                return
            raw = zlib.decompress(ppath.read_bytes())
            off = 8
            n_stops = struct.unpack_from("<I", raw, off)[0]
            off += 4 + n_stops * 8  # skip lat/lon floats
            for _ in range(n_stops):
                cnt = raw[off]
                off += 1 + cnt * 4
            n_pats = struct.unpack_from("<I", raw, off)[0]
            off += 4
            patterns: list[tuple[int, int, list[int]]] = []
            stop_pats: list[list[tuple[int, int]]] = [[] for _ in range(n_stops)]
            rd_pats: dict[tuple[int, int], list[int]] = {}
            for pidx in range(n_pats):
                ridx, n_s, did, _is_ac = struct.unpack_from("<IHBB", raw, off)
                off += 8
                s_idxs = list(struct.unpack_from(f"<{n_s}H", raw, off))
                off += 2 * n_s
                patterns.append((ridx, did, s_idxs))
                rd_pats.setdefault((ridx, did), []).append(pidx)
                for pos, sidx in enumerate(s_idxs):
                    if 0 <= sidx < n_stops:
                        stop_pats[sidx].append((pidx, pos))
            n_trips = struct.unpack_from("<I", raw, off)[0]
            off += 4
            trips: list[tuple[int, int, int, list[int]]] = []
            for _ in range(n_trips):
                pidx, cidx, start_sec, n_d = struct.unpack_from("<HBiH", raw, off)
                off += 9
                deltas = struct.unpack_from(f"<{n_d}H", raw, off)
                off += 2 * n_d
                cum: list[int] = []
                cur = start_sec
                for d in deltas:
                    cur += d
                    cum.append(cur)
                trips.append((pidx, cidx, start_sec, cum))
            self._tt_patterns = patterns
            self._tt_trips = trips
            self._tt_stop_patterns = stop_pats
            self._tt_route_dir_patterns = rd_pats
            self._tt_loaded = True

    def get_planner_binary_path(self) -> Path:
        return self.data_dir / "planner.bin.zlib"

    def get_version_info(self) -> dict[str, Any]:
        self._ensure_caches()
        return {
            "db_build_hash": self._meta.get("build_hash"),
            "gtfs_date": self._meta.get("gtfs_date"),
            "db_available": self.health_check(),
        }

    def get_database_stats(self) -> dict[str, Any]:
        self._ensure_caches()
        s = self._stats
        return {
            "stops": int(s.get("stops", len(self._stop_by_idx))),
            "routes": int(s.get("routes", len(self._routes))),
            "unique_route_numbers": int(s.get("unique_route_numbers", len(self._route_by_short))),
            "trips": int(s.get("trips", 0)),
            "shapes": int(s.get("shapes", 0)),
            "stop_times": int(s.get("stop_times", 0)),
            "fare_rules": int(s.get("fare_rules", 0)),
            "fare_verified_samples": int(s.get("fare_verified_samples", 0)),
            "fare_verified_matched": int(s.get("fare_verified_matched", 0)),
            "stops_kn_pct": float(s.get("stops_kn_pct", 0.0)),
            "routes_kn_pct": float(s.get("routes_derived_kn_pct", 0.0)),
            "routes_derived_kn_pct": float(s.get("routes_derived_kn_pct", 0.0)),
            "data_source": "static_prebuilt",
            "build_hash": self._meta.get("build_hash"),
            "gtfs_date": self._meta.get("gtfs_date"),
        }

    def get_stops_geojson_bytes(self) -> bytes:
        self._ensure_caches()
        return self._stops_geojson_bytes

    def get_stop(self, stop_id: str | None) -> dict[str, Any] | None:
        if not stop_id:
            return None
        self._ensure_caches()
        s = self._stop_by_id.get(stop_id)
        if s is None:
            return None
        return {
            "stop_id": s["stop_id"],
            "stop_idx": s["stop_idx"],
            "stop_code": "",
            "stop_name": s["stop_name"],
            "stop_name_kn": s.get("stop_name_kn"),
            "lat": s["lat"],
            "lon": s["lon"],
        }

    def get_stop_by_idx(self, stop_idx: int) -> dict[str, Any] | None:
        self._ensure_caches()
        if 0 <= stop_idx < len(self._stop_by_idx):
            s = self._stop_by_idx[stop_idx]
            return {
                "stop_id": s["stop_id"],
                "stop_idx": s["stop_idx"],
                "stop_code": "",
                "stop_name": s["stop_name"],
                "stop_name_kn": s.get("stop_name_kn"),
                "lat": s["lat"],
                "lon": s["lon"],
            }
        return None

    def get_route_meta(self, route_id: str | None) -> dict[str, Any] | None:
        if not route_id:
            return None
        self._ensure_caches()
        base = route_id.split("~", 1)[0].strip()
        r = self._route_by_id.get(base)
        if r is None and base in self._route_by_short:
            r = self._route_by_short[base][0]
        if r is None:
            return None
        return {
            "route_id": r["route_id"],
            "route_idx": r["route_idx"],
            "route_short_name": r["route_short_name"],
            "route_long_name": r["route_long_name"],
            "route_long_name_kn": r.get("route_long_name_kn"),
            "route_desc": r.get("route_desc") or "",
            "service_category": service_category_for_route(r["route_short_name"], r.get("route_desc") or ""),
        }

    def resolve_route_candidates(
        self, working_id: str | None, route_hint: str | None = None
    ) -> tuple[str | None, list[str]]:
        """Resolve a live working ID or route short name to candidate GTFS route_ids."""
        self._ensure_caches()
        if working_id:
            meta = self.get_route_meta(working_id)
            if meta:
                return meta["route_short_name"], [meta["route_id"]]

        candidates_text: list[str] = []
        if working_id:
            raw = working_id[2:].strip() if working_id.startswith("c:") else working_id.strip()
            raw = raw.split("~", 1)[0].strip()
            if raw:
                candidates_text.append(raw)
        if route_hint and route_hint.strip() and route_hint.strip() not in candidates_text:
            candidates_text.append(route_hint.strip())

        for txt in candidates_text:
            upper = txt.upper()
            rids = self._route_ids_by_short.get(upper)
            if rids:
                first_meta = self.get_route_meta(rids[0])
                return (first_meta["route_short_name"] if first_meta else txt), list(rids)
            norm = _norm(txt)
            if norm:
                rids = self._route_ids_by_norm.get(norm)
                if rids:
                    first_meta = self.get_route_meta(rids[0])
                    return (first_meta["route_short_name"] if first_meta else txt), list(rids)

        if candidates_text:
            for cand in candidates_text:
                if not looks_like_raw_id(cand):
                    return cand, []
        return None, []

    def resolve_route_no(
        self, working_id: str | None, route_hint: str | None = None
    ) -> tuple[str | None, str | None]:
        short, rids = self.resolve_route_candidates(working_id, route_hint=route_hint)
        return short, (rids[0] if rids else None)

    def get_active_service_ids(self, target_date: date | None = None) -> set[str]:
        self._ensure_caches()
        d = target_date or datetime.now(_IST).date()
        ymd = d.strftime("%Y%m%d")
        day_bit = 6 if ymd in self.holidays else d.weekday()
        active: set[str] = set()
        for c in self._calendar:
            if c["start"] <= ymd <= c["end"] and (int(c["mask"]) & (1 << day_bit)):
                active.add(c["service_id"])
        return active

    def get_active_cal_idxs(self, target_date: date | None = None) -> set[int]:
        self._ensure_caches()
        d = target_date or datetime.now(_IST).date()
        ymd = d.strftime("%Y%m%d")
        day_bit = 6 if ymd in self.holidays else d.weekday()
        return {
            i
            for i, c in enumerate(self._calendar)
            if c["start"] <= ymd <= c["end"] and (int(c["mask"]) & (1 << day_bit))
        }

    def get_route_ordered_stops(self, route_id: str, direction_id: int) -> list[dict[str, Any]]:
        self._ensure_caches()
        base = route_id.split("~", 1)[0].strip()
        vlist = self._variants_by_route.get(base, [])
        var = next((v for v in vlist if v["direction_id"] == direction_id), None)
        if var is None:
            return []
        sidxs = var.get("stop_idxs") or []
        sdists = var.get("stop_dists") or []
        out: list[dict[str, Any]] = []
        for pos, sidx in enumerate(sidxs):
            s = self._stop_by_idx[sidx]
            out.append(
                {
                    "stop_sequence": pos + 1,
                    "stop_id": s["stop_id"],
                    "stop_idx": sidx,
                    "stop_name": sanitize_stop_name(s["stop_name"]),
                    "stop_name_kn": s.get("stop_name_kn"),
                    "lat": s["lat"],
                    "lon": s["lon"],
                    "dist": sdists[pos] if pos < len(sdists) else 0.0,
                }
            )
        return out

    def resolve_destination(
        self,
        trip_id: str | None,
        route_id: str | None,
        direction_id: int | None,
        ordered_stops: list[dict[str, Any]] | None = None,
    ) -> tuple[str, str | None]:
        self._ensure_caches()
        del trip_id
        if ordered_stops:
            last = ordered_stops[-1]
            nm = sanitize_stop_name(last.get("stop_name"))
            if nm != "Unnamed stop":
                return nm, last.get("stop_name_kn")
        if route_id:
            base = route_id.split("~", 1)[0].strip()
            vlist = self._variants_by_route.get(base, [])
            var = next(
                (v for v in vlist if direction_id is None or v["direction_id"] == direction_id),
                vlist[0] if vlist else None,
            )
            if var:
                hs = (var.get("headsign") or "").strip()
                if hs and hs != "Not available":
                    return hs, var.get("headsign_kn")
                sidxs = var.get("stop_idxs") or []
                if sidxs:
                    last_s = self._stop_by_idx[sidxs[-1]]
                    return sanitize_stop_name(last_s["stop_name"]), last_s.get("stop_name_kn")
        return "Not available", None

    def get_route_workings(
        self, route_id: str | None, route_short_name: str | None = None
    ) -> list[dict[str, Any]]:
        if not route_id and not route_short_name:
            return []
        self._ensure_caches()
        base = (route_id or "").split("~", 1)[0].strip()
        short = (route_short_name or "").strip()
        if not short and base in self._route_by_id:
            short = self._route_by_id[base]["route_short_name"]
        if not short:
            return []
        cand_routes = self._route_by_short.get(short, [])
        if base in self._route_by_id and self._route_by_id[base] not in cand_routes:
            cand_routes = [self._route_by_id[base], *cand_routes]

        workings: list[dict[str, Any]] = []
        seen: set[tuple[str, int, str]] = set()
        rows: list[tuple[dict[str, Any], dict[str, Any]]] = []
        for r in cand_routes:
            for v in self._variants_by_route.get(r["route_id"], []):
                rows.append((r, v))
        rows.sort(key=lambda rv: (rv[0]["route_id"] != base, -int(rv[1].get("trip_count", 0))))

        for r, v in rows[:12]:
            sidxs = v.get("stop_idxs") or []
            stops_count = len(sidxs)
            if stops_count >= 2:
                s0 = sanitize_stop_name(self._stop_by_idx[sidxs[0]]["stop_name"])
                s1 = sanitize_stop_name(self._stop_by_idx[sidxs[-1]]["stop_name"])
                vname = f"{s0} → {s1}"
            else:
                vname = (v.get("headsign") or "").strip() or (r.get("route_long_name") or "").strip() or short
            sig = (r["route_id"], int(v["direction_id"]), vname)
            if sig in seen:
                continue
            seen.add(sig)
            workings.append(
                {
                    "route_id": r["route_id"],
                    "route_short_name": r["route_short_name"],
                    "direction_id": int(v["direction_id"]),
                    "variant_name": vname,
                    "stops_count": stops_count,
                    "trips_per_day": int(v.get("trip_count", 0)),
                }
            )
            if len(workings) >= 6:
                break
        return workings

    def _infer_area_hint(self, stop_name: str) -> str:
        if "(" in stop_name and ")" in stop_name:
            inner = stop_name.split("(", 1)[1].split(")", 1)[0].strip()
            if inner:
                return inner
        parts = [w for w in stop_name.split() if len(w) > 2]
        if len(parts) >= 2:
            return " ".join(parts[-2:])
        return "Bengaluru"

    def search(
        self,
        query: str,
        limit: int = 8,
        lat: float | None = None,
        lon: float | None = None,
    ) -> dict[str, Any]:
        q = (query or "").strip()
        if not q:
            return {"stops": [], "routes": []}
        self._ensure_caches()
        q_lower = q.lower()
        q_norm = _norm(q)
        q_clean = _clean_stop_query(q)
        q_clean_lower = q_clean.lower()
        q_clean_norm = _norm(q_clean)
        q_tokens = _TOKEN_RE.findall(q_clean_lower or q_lower)

        # Stops search
        scored_stops: dict[str, tuple[tuple[int, int, int, int, str], dict[str, Any]]] = {}

        def add_stop(row: tuple[str, int, str, str, str, str, float, float], tier: int, subrank: int = 0) -> None:
            sid, sidx, scode, sname, sname_kn, _snorm, slat, slon = row
            rcnt = len(self._stop_routes[sidx]) if sidx < len(self._stop_routes) else 0
            dist_pen = int(round(haversine_m(lat, lon, slat, slon) / 3000.0)) if (lat is not None and lon is not None) else 0
            key = (tier, subrank + dist_pen, -rcnt, len(sname), sname.lower())
            prev = scored_stops.get(sid)
            if prev is None or key < prev[0]:
                scored_stops[sid] = (
                    key,
                    {
                        "stop_id": sid,
                        "stop_code": scode,
                        "stop_name": sname,
                        "stop_name_kn": sname_kn or None,
                        "lat": slat,
                        "lon": slon,
                        "route_count": rcnt,
                        "area_hint": self._infer_area_hint(sname),
                    },
                )

        # 0) Aliases
        alias_hits: list[tuple[str, int, bool]] = []
        for k in (q_lower, q_norm, q_clean_lower, q_clean_norm):
            if k and k in self._alias_lookup:
                alias_hits.extend((t[0], t[2], True) for t in self._alias_lookup[k])
        if not alias_hits and len(q_clean_lower) >= 3:
            for ak, targets in self._alias_lookup.items():
                if ak.startswith(q_clean_lower) or (q_clean_norm and ak.startswith(q_clean_norm)):
                    alias_hits.extend((t[0], t[2] + 1, False) for t in targets)
        if alias_hits:
            for target_l, arank, is_ex in alias_hits[:8]:
                for row in self._stop_rows:
                    snl = row[3].lower()
                    if snl == target_l:
                        add_stop(row, 0 if is_ex else 1, 1 + arank)
                    elif target_l in snl:
                        add_stop(row, 2, 1 + arank * 2)

        # 1) Direct exact / prefix / token / Kannada match
        probes = [q_lower] + ([q_clean_lower] if q_clean_lower != q_lower else [])
        q_nospace = q.replace(" ", "")
        for row in self._stop_rows:
            sname = row[3]
            sname_kn = row[4]
            snl = sname.lower()
            matched = False
            for ql in probes:
                if snl == ql:
                    add_stop(row, 0, 0)
                    matched = True
                    break
                if snl.startswith(ql):
                    add_stop(row, 1, 0)
                    matched = True
                    break
            if matched:
                continue
            if sname_kn and (q in sname_kn or q_nospace in sname_kn.replace(".", "").replace(" ", "")):
                add_stop(row, 1, 0)
                continue
            words = _TOKEN_RE.findall(snl)
            if q_tokens and all(any(w.startswith(qt) for w in words) for qt in q_tokens):
                add_stop(row, 2, 0)
            elif len(q_lower) >= 3 and q_lower in snl:
                add_stop(row, 3, 1)

        # 2) Trigram fuzzy fallback
        probe_norm = q_clean_norm or q_norm
        if len(scored_stops) < limit and len(probe_norm) >= 4:
            q_tris = _trigrams(probe_norm)
            counts: dict[int, int] = {}
            for tg in q_tris:
                for sidx in self._stop_trigram_idx.get(tg, ()):
                    counts[sidx] = counts.get(sidx, 0) + 1
            min_hits = max(1, len(q_tris) // 3)
            cands = sorted(
                ((cnt, sidx) for sidx, cnt in counts.items() if cnt >= min_hits),
                reverse=True,
            )[:120]
            max_edits = 1 if len(probe_norm) <= 6 else 2
            for _cnt, sidx in cands:
                row = self._stop_rows[sidx]
                snorm = row[5]
                if not snorm:
                    continue
                d = _bounded_edit_distance(probe_norm, snorm[: len(probe_norm) + 2], max_edits)
                if d <= max_edits:
                    add_stop(row, 4, d * 10)
                    continue
                ratio = SequenceMatcher(None, probe_norm, snorm).ratio()
                if ratio >= 0.72:
                    add_stop(row, 4, int((1.0 - ratio) * 100))

        stops_out = [item for _k, item in sorted(scored_stops.values(), key=lambda x: x[0])[:limit]]

        # Routes search
        scored_routes: dict[str, tuple[tuple[int, int, str], dict[str, Any]]] = {}

        def add_route(row: tuple[str, int, str, str, str, str, str], tier: int, subrank: int) -> None:
            rid, _ridx, short, long_en, long_kn, desc, _snorm = row
            clean_desc = sanitize_route_desc(desc)
            key = (tier, subrank, short.lower())
            prev = scored_routes.get(rid)
            if prev is None or key < prev[0]:
                scored_routes[rid] = (
                    key,
                    {
                        "route_id": rid,
                        "route_short_name": short,
                        "route_long_name": long_en,
                        "route_long_name_kn": long_kn or None,
                        "route_desc": clean_desc,
                    },
                )

        alt_no_v = q_norm[1:] if len(q_norm) >= 3 and q_norm.startswith("v") else None
        alt_with_v = f"v{q_norm}" if (q_norm and not q_norm.startswith("v")) else None
        is_bare_num = q_norm.isdigit() and 1 <= len(q_norm) <= 4
        for row in self._route_rows:
            _rid, _ridx, short, long_en, long_kn, _desc, snorm = row
            sl = short.lower()
            su = short.upper()
            if sl == q_lower:
                add_route(row, 0, len(short))
            elif q_norm and snorm == q_norm:
                add_route(row, 1, len(short))
            elif is_bare_num and (su == q_norm or su.startswith(f"{q_norm}-") or su.startswith(f"{q_norm} ")):
                add_route(row, 2, len(short))
            elif sl.startswith(f"{q_lower}-") or sl.startswith(f"{q_lower} "):
                add_route(row, 2, len(short))
            elif is_bare_num and su.startswith(f"V-{q_norm}"):
                add_route(row, 3, len(short) + 10)
            elif sl.startswith(q_lower) or (q_norm and snorm.startswith(q_norm)):
                add_route(row, 3, len(short))
            elif (alt_no_v and snorm == alt_no_v) or (alt_with_v and snorm == alt_with_v):
                add_route(row, 3, len(short))
            elif long_kn and q in long_kn:
                add_route(row, 5, len(short))
            elif len(q_lower) >= 3 and q_lower in long_en.lower():
                add_route(row, 5, len(short) + 20)

        if len(scored_routes) < limit and 3 <= len(q_norm) <= 10:
            max_edits = 1 if len(q_norm) <= 5 else 2
            for row in self._route_rows:
                rid, _ridx, short, _le, _lk, _d, snorm = row
                if rid in scored_routes:
                    continue
                if q_norm in snorm:
                    add_route(row, 6, len(short))
                elif abs(len(snorm) - len(q_norm)) <= max_edits:
                    d = _bounded_edit_distance(q_norm, snorm, max_edits)
                    if d <= max_edits:
                        add_route(row, 7, d * 100 + len(short))

        routes_out: list[dict[str, Any]] = []
        seen_sigs: set[tuple[str, str]] = set()
        for _k, item in sorted(scored_routes.values(), key=lambda x: x[0]):
            sig = (item["route_short_name"].strip().upper(), item["route_long_name"].strip().lower())
            if sig in seen_sigs:
                continue
            seen_sigs.add(sig)
            routes_out.append(item)
            if len(routes_out) >= limit:
                break

        return {"stops": stops_out, "routes": routes_out}

    def list_routes(
        self,
        q: str = "",
        bus_type: str = "",
        ac: str = "",
        sort: str = "name",
        offset: int = 0,
        limit: int = 40,
    ) -> dict[str, Any]:
        self._ensure_caches()
        q_l = q.strip().lower()
        q_n = _norm(q)
        bt_f = bus_type.strip().lower()
        ac_f = ac.strip().lower()

        items: list[dict[str, Any]] = []
        seen: set[tuple[str, str]] = set()
        for r in self._routes:
            short = r["route_short_name"]
            long_en = r["route_long_name"] or ""
            long_kn = r.get("route_long_name_kn") or ""
            desc = r.get("route_desc") or ""
            cat = service_category_for_route(short, desc)
            is_ac = cat in ("ac_volvo", "vajra", "vayu_vajra")
            if bt_f and bt_f != "all":
                if bt_f == "ac" and not is_ac:
                    continue
                elif bt_f == "non_ac" and is_ac:
                    continue
                elif bt_f not in ("ac", "non_ac") and cat != bt_f:
                    continue
            if ac_f == "true" and not is_ac:
                continue
            if ac_f == "false" and is_ac:
                continue
            if q_l and q_l not in short.lower() and q_l not in long_en.lower() and q.strip() not in long_kn:
                if not q_n or q_n not in _norm(short):
                    continue
            sig = (short.upper(), long_en.lower())
            if sig in seen:
                continue
            seen.add(sig)
            items.append(
                {
                    "route_id": r["route_id"],
                    "route_short_name": short,
                    "route_long_name": long_en,
                    "route_long_name_kn": long_kn or None,
                    "route_long_name_kn_derived": bool(long_kn),
                    "route_desc": desc,
                    "service_category": cat,
                }
            )
        if sort == "category":
            items.sort(key=lambda x: (x["service_category"], len(x["route_short_name"]), x["route_short_name"].lower()))
        elif sort == "route_long_name":
            items.sort(key=lambda x: (x["route_long_name"].lower(), x["route_short_name"].lower()))
        else:
            items.sort(key=lambda x: (len(x["route_short_name"]), x["route_short_name"].lower()))
        return {"total": len(items), "routes": items[offset : offset + limit], "limit": limit, "offset": offset}

    def get_route_detail(self, route_id: str, target_date: date | None = None) -> dict[str, Any] | None:
        self._ensure_caches()
        self._ensure_shapes()
        self._ensure_timetable_index()
        rmeta = self.get_route_meta(route_id)
        if rmeta is None:
            return None
        canonical_id = rmeta["route_id"]
        ridx = rmeta["route_idx"]
        vlist = self._variants_by_route.get(canonical_id, [])
        d_date = target_date or datetime.now(_IST).date()
        active_cals = self.get_active_cal_idxs(d_date)

        # Related variants sharing route_short_name
        short_name = rmeta["route_short_name"]
        related_variants: list[dict[str, Any]] = []
        seen_rel: set[str] = set()
        for rr in self._route_by_short.get(short_name, [])[:20]:
            rid_r = rr["route_id"]
            if rid_r in seen_rel:
                continue
            seen_rel.add(rid_r)
            vs = self._variants_by_route.get(rid_r, [])
            t_sum = sum(int(v.get("trip_count", 0)) for v in vs)
            s_max = max((len(v.get("stop_idxs") or []) for v in vs), default=0)
            related_variants.append(
                {
                    "route_id": rid_r,
                    "route_short_name": rr["route_short_name"],
                    "route_long_name": rr["route_long_name"],
                    "trip_count": t_sum,
                    "stops_count": s_max,
                }
            )
        related_variants.sort(key=lambda x: (x["route_id"] != canonical_id, -x["trip_count"]))

        shapes_out: list[dict[str, Any]] = []
        directions_out: list[dict[str, Any]] = []
        seen_shapes: set[str] = set()
        min_lat, max_lat = 90.0, -90.0
        min_lon, max_lon = 180.0, -180.0

        for v in sorted(vlist, key=lambda item: int(item["direction_id"])):
            did = int(v["direction_id"])
            shid = v.get("shape_id")
            if shid and shid not in seen_shapes and shid in self._shapes:
                seen_shapes.add(shid)
                coords = self._shapes[shid]
                for ln, lt in coords:
                    min_lon = min(min_lon, ln)
                    max_lon = max(max_lon, ln)
                    min_lat = min(min_lat, lt)
                    max_lat = max(max_lat, lt)
                shapes_out.append({"shape_id": shid, "direction_id": did, "coordinates": coords})

            ordered = self.get_route_ordered_stops(canonical_id, did)
            for s in ordered:
                min_lon = min(min_lon, s["lon"])
                max_lon = max(max_lon, s["lon"])
                min_lat = min(min_lat, s["lat"])
                max_lat = max(max_lat, s["lat"])

            starts: list[int] = []
            all_starts: list[int] = []
            pat_set = set(self._tt_route_dir_patterns.get((ridx, did), []))
            for t in self._tt_trips:
                if t[0] in pat_set:
                    all_starts.append(t[2])
                    if not active_cals or t[1] in active_cals:
                        starts.append(t[2])
            if not starts:
                starts = all_starts
            starts.sort()
            first_bus = format_sec_hhmm(starts[0]) if starts else None
            last_bus = format_sec_hhmm(starts[-1]) if starts else None
            freq_min = None
            if len(starts) >= 2:
                gaps = [(b - a) / 60.0 for a, b in zip(starts, starts[1:]) if 60 <= (b - a) <= 7200]
                if gaps:
                    gaps.sort()
                    freq_min = round(gaps[len(gaps) // 2])
            directions_out.append(
                {
                    "direction_id": did,
                    "label": "UP" if did == 0 else "DOWN",
                    "headsign": v.get("headsign") or "",
                    "shape_id": shid,
                    "trip_count": len(starts),
                    "first_bus": first_bus,
                    "last_bus": last_bus,
                    "frequency_min": freq_min,
                    "departures": [format_sec_hhmm(s) for s in starts[:120]],
                    "stops": ordered,
                }
            )

        bbox = (
            [round(min_lon, 5), round(min_lat, 5), round(max_lon, 5), round(max_lat, 5)]
            if min_lon <= max_lon and min_lat <= max_lat
            else None
        )
        return {
            "route_id": canonical_id,
            "route_short_name": short_name,
            "route_long_name": rmeta["route_long_name"] or "",
            "route_long_name_kn": rmeta.get("route_long_name_kn"),
            "route_long_name_kn_derived": bool(rmeta.get("route_long_name_kn")),
            "route_desc": sanitize_route_desc(rmeta.get("route_desc")),
            "bbox": bbox,
            "shapes": shapes_out,
            "directions": directions_out,
            "stops": directions_out[0]["stops"] if directions_out else [],
            "variants": related_variants,
        }

    def get_fare_chart(self) -> dict[str, Any]:
        self._ensure_caches()
        return self._fare_chart

    def calculate_fare(
        self,
        from_stop_id: str,
        to_stop_id: str,
        service: str = "ordinary",
        route_id: str | None = None,
        passengers: int = 1,
        include_routes: bool = False,
    ) -> dict[str, Any]:
        self._ensure_fares()
        o = self.get_stop(from_stop_id)
        d = self.get_stop(to_stop_id)
        if o is None or d is None:
            raise KeyError("Stop not found")
        svc = (service or "ordinary").strip().lower()
        if svc in ("ac", "ac_volvo", "electric_a"):
            svc = "vajra"
        elif svc in ("airport", "kia", "vayu_vajra"):
            svc = "vayu_vajra"
        elif svc not in ("ordinary", "vajra", "vayu_vajra"):
            svc = "ordinary"
        km_straight = haversine_m(o["lat"], o["lon"], d["lat"], d["lon"]) / 1000.0
        pax = max(1, min(10, int(passengers)))

        # Routes covering both origin and destination stop_idx
        o_routes = {r_idx for r_idx, _ in self._stop_routes[o["stop_idx"]]}
        d_routes = {r_idx for r_idx, _ in self._stop_routes[d["stop_idx"]]}
        common_ridxs = sorted(o_routes & d_routes)
        routes_cov = (
            [
                {
                    "route_id": self._routes[ri]["route_id"],
                    "route_short_name": self._routes[ri]["route_short_name"],
                    "route_long_name": self._routes[ri]["route_long_name"],
                    "service_category": service_category_for_route(
                        self._routes[ri]["route_short_name"],
                        self._routes[ri].get("route_desc") or "",
                    ),
                }
                for ri in common_ridxs[:12]
            ]
            if include_routes
            else []
        )

        def finalize(unit_price: float, cat: str, src: str, approx: bool, dist_km: float | None, note: str | None) -> dict[str, Any]:
            airport_note = (
                "Airport service (KIA) — toll/zone rules may apply; reported city-hub ceiling ₹425 (GTFS lists up to ₹460 on KIA-8C)."
                if cat == "vayu_vajra"
                else None
            )
            return {
                "from_stop": o,
                "to_stop": d,
                "unit_price": unit_price,
                "price": round(unit_price * pax, 2),
                "passengers": pax,
                "currency": "INR",
                "service": cat,
                "source": src,
                "approximate": approx,
                "distance_km": round(dist_km, 2) if dist_km is not None else None,
                "note": note,
                "airport_note": airport_note,
                "routes_covering": routes_cov,
            }

        def lookup_route_fare(ridx: int) -> float | None:
            entry = self._fare_routes.get(ridx)
            if entry is None:
                return None
            pos_map, n, mv = entry
            i = pos_map.get(o["stop_idx"])
            j = pos_map.get(d["stop_idx"])
            if i is None or j is None:
                return None
            pi = mv[i * n + j]
            if pi == 0:
                pi = mv[j * n + i]
            if pi > 0:
                pr = float(self._fare_prices[pi - 1])
                if not (km_straight < 0.5 and pr > 80):
                    return pr
            return None

        if route_id:
            rm = self.get_route_meta(route_id)
            if rm is not None:
                pr = lookup_route_fare(rm["route_idx"])
                if pr is not None:
                    return finalize(pr, rm["service_category"], "gtfs_fare_rules", False, km_straight, None)

        matched: list[float] = []
        for ri in common_ridxs:
            rm = self._routes[ri]
            cat = service_category_for_route(rm["route_short_name"], rm.get("route_desc") or "")
            if cat != svc:
                continue
            pr = lookup_route_fare(ri)
            if pr is not None:
                matched.append(pr)
                if len(matched) >= 15:
                    break
        if matched:
            matched.sort()
            return finalize(matched[len(matched) // 2], svc, "gtfs_fare_rules", False, km_straight, None)

        mult = float(self._fare_chart.get("road_distance_multiplier", 1.28))
        est_km = max(0.2, km_straight * mult)
        slabs = self._fare_chart.get("slabs", {}).get(svc, [{"max_km": 999.0, "fare": 20}])
        est_price = float(slabs[-1]["fare"])
        for slab in slabs:
            if est_km <= float(slab["max_km"]):
                est_price = float(slab["fare"])
                break
        return finalize(
            est_price,
            svc,
            "distance_estimate",
            True,
            est_km,
            "Approximate fare from researched distance slabs (route stop-pair not in GTFS fare_rules).",
        )

    def get_nearby_stops(
        self, lat: float, lon: float, radius_m: float = 800.0, limit: int = 12
    ) -> list[dict[str, Any]]:
        self._ensure_caches()
        cands: list[dict[str, Any]] = []
        for s in self._stop_by_idx:
            if abs(s["lat"] - lat) > 0.02 or abs(s["lon"] - lon) > 0.02:
                continue
            d = haversine_m(lat, lon, s["lat"], s["lon"])
            if d <= radius_m:
                cands.append(
                    {
                        "stop_id": s["stop_id"],
                        "stop_code": "",
                        "stop_name": s["stop_name"],
                        "stop_name_kn": s.get("stop_name_kn"),
                        "lat": s["lat"],
                        "lon": s["lon"],
                        "distance_m": round(d),
                    }
                )
        cands.sort(key=lambda x: x["distance_m"])
        return cands[:limit]

    def get_stop_scheduled_arrivals(
        self,
        stop_id: str,
        now_dt: datetime | None = None,
        window_minutes: int = 90,
        limit: int = 30,
    ) -> dict[str, Any]:
        self._ensure_timetable_index()
        stop = self.get_stop(stop_id)
        if stop is None:
            raise KeyError("Stop not found")
        sidx = stop["stop_idx"]
        now_ist = (now_dt or datetime.now(_IST)).astimezone(_IST)
        sec_today = now_ist.hour * 3600 + now_ist.minute * 60 + now_ist.second
        today_date = now_ist.date()
        yest_date = today_date - timedelta(days=1)
        today_cals = self.get_active_cal_idxs(today_date)
        yest_cals = self.get_active_cal_idxs(yest_date)
        window_s = window_minutes * 60

        seen_short: set[str] = set()
        routes_out: list[dict[str, Any]] = []
        for ridx, _did in self._stop_routes[sidx]:
            r = self._routes[ridx]
            sn = r["route_short_name"]
            if sn in seen_short:
                continue
            seen_short.add(sn)
            routes_out.append(
                {
                    "route_id": r["route_id"],
                    "route_short_name": sn,
                    "route_long_name": r["route_long_name"] or "",
                    "route_desc": r.get("route_desc") or "",
                }
            )
        routes_out.sort(key=lambda x: (len(x["route_short_name"]), x["route_short_name"]))

        pat_pos = {pidx: pos for pidx, pos in self._tt_stop_patterns[sidx]}
        arrivals: list[dict[str, Any]] = []
        for pidx, cidx, _start, cum in self._tt_trips:
            pos = pat_pos.get(pidx)
            if pos is None or pos >= len(cum):
                continue
            dep_sec = cum[pos]
            ridx, did, s_idxs = self._tt_patterns[pidx]
            if (not today_cals or cidx in today_cals) and sec_today <= dep_sec <= sec_today + window_s:
                eta_s = dep_sec - sec_today
            elif sec_today < 4 * 3600 and (not yest_cals or cidx in yest_cals) and (sec_today + 86400) <= dep_sec <= (sec_today + 86400 + window_s):
                eta_s = dep_sec - (sec_today + 86400)
            else:
                continue
            r = self._routes[ridx]
            last_name = self._stop_by_idx[s_idxs[-1]]["stop_name"] if s_idxs else ""
            arrivals.append(
                {
                    "route_id": r["route_id"],
                    "route_no": r["route_short_name"],
                    "route_long_name": r["route_long_name"] or "",
                    "direction_id": did,
                    "headsign": last_name,
                    "trip_id": f"p{pidx}_{dep_sec}",
                    "scheduled_time": format_sec_hhmm(dep_sec),
                    "eta_seconds": eta_s,
                    "eta_label": "SCHEDULED",
                    "vehicle_no": None,
                    "bus_type": r["bus_type"],
                }
            )
        arrivals.sort(key=lambda a: a["eta_seconds"])
        return {"stop": stop, "routes": routes_out, "scheduled_arrivals": arrivals[:limit]}

    def get_timetable(
        self,
        route_id: str,
        direction_id: int = 0,
        stop_id: str | None = None,
        target_date: date | None = None,
    ) -> dict[str, Any]:
        self._ensure_timetable_index()
        rmeta = self.get_route_meta(route_id)
        if rmeta is None:
            raise KeyError("Route not found")
        canonical_id = rmeta["route_id"]
        ridx = rmeta["route_idx"]
        d_date = target_date or datetime.now(_IST).date()
        active_cals = self.get_active_cal_idxs(d_date)
        ymd = d_date.strftime("%Y%m%d")
        day_type = (
            "holiday_sunday"
            if ymd in self.holidays
            else ("sunday" if d_date.weekday() == 6 else ("saturday" if d_date.weekday() == 5 else "weekday"))
        )
        ordered_stops = self.get_route_ordered_stops(canonical_id, direction_id)
        chosen_stop_id = stop_id or (ordered_stops[0]["stop_id"] if ordered_stops else None)
        chosen_stop = self.get_stop(chosen_stop_id) if chosen_stop_id else None

        departures: list[dict[str, Any]] = []
        if chosen_stop is not None:
            target_sidx = chosen_stop["stop_idx"]
            pat_set = set(self._tt_route_dir_patterns.get((ridx, direction_id), []))
            pat_pos: dict[int, tuple[int, str]] = {}
            for pidx in pat_set:
                _r, _d, s_idxs = self._tt_patterns[pidx]
                if target_sidx in s_idxs:
                    last_name = self._stop_by_idx[s_idxs[-1]]["stop_name"] if s_idxs else ""
                    pat_pos[pidx] = (s_idxs.index(target_sidx), last_name)
            for pidx, cidx, _start, cum in self._tt_trips:
                info = pat_pos.get(pidx)
                if info is None:
                    continue
                if active_cals and cidx not in active_cals:
                    continue
                pos, headsign = info
                if pos >= len(cum):
                    continue
                sec = cum[pos]
                departures.append(
                    {
                        "trip_id": f"p{pidx}_{sec}",
                        "headsign": headsign,
                        "dep_sec": sec,
                        "time": format_sec_hhmm(sec),
                        "next_day": sec >= 86400,
                    }
                )
            departures.sort(key=lambda x: x["dep_sec"])

        return {
            "route": rmeta,
            "direction_id": direction_id,
            "date": d_date.isoformat(),
            "day_type": day_type,
            "stop": chosen_stop,
            "stops": ordered_stops,
            "departures": departures,
        }
