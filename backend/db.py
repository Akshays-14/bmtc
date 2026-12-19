"""SQLite query layer (Phase 2): stops, search (EN+KN+vehicle), fares, timetable, nearby, and route details."""

from __future__ import annotations

import json
import math
import re
import sqlite3
import threading
from datetime import date, datetime, timedelta, timezone
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any

from backend.models import looks_like_raw_id, sanitize_route_desc, sanitize_stop_name


def parse_gtfs_time_sec(raw: str | None) -> int | None:
    """Parse GTFS HH:MM:SS (including >= 24:00:00) into seconds since service-day start."""
    if not raw:
        return None
    val = raw.strip()
    if not val:
        return None
    parts = val.split(":")
    if len(parts) != 3:
        return None
    try:
        h, m, s = int(parts[0]), int(parts[1]), int(parts[2])
    except ValueError:
        return None
    if h < 0 or m < 0 or m >= 60 or s < 0 or s >= 60:
        return None
    return h * 3600 + m * 60 + s

_NON_ALNUM_RE = re.compile(r"[^a-z0-9]")
_TOKEN_RE = re.compile(r"[a-zA-Z0-9\u0C80-\u0CFF]+")
_STOP_NOISE_RE = re.compile(
    r"\b(?:bus\s*stop|bus\s*stand|bus\s*station|ttmc|station|stand|stn|cross|circle|gate|road|rd|flyover)\b",
    re.IGNORECASE,
)
_IST = timezone(timedelta(hours=5, minutes=30))
_WEEKDAY_COLS = (
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
)


def _norm(text: str) -> str:
    return _NON_ALNUM_RE.sub("", text.lower())


def _clean_stop_query(q: str) -> str:
    cleaned = _STOP_NOISE_RE.sub(" ", q).strip()
    cleaned = " ".join(cleaned.split())
    return cleaned if len(cleaned) >= 2 else q.strip()


def _trigrams(norm_text: str) -> set[str]:
    if len(norm_text) < 3:
        return {norm_text} if norm_text else set()
    return {norm_text[i : i + 3] for i in range(len(norm_text) - 2)}


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371000.0
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))


def format_sec_hhmm(sec: int) -> str:
    """Format seconds since service-day start as HH:MM (wraps >=24h with +1d note if needed)."""
    total_min = sec // 60
    h = (total_min // 60) % 24
    m = total_min % 60
    return f"{h:02d}:{m:02d}"


def _bounded_edit_distance(a: str, b: str, max_dist: int = 2) -> int:
    la, lb = len(a), len(b)
    if abs(la - lb) > max_dist:
        return max_dist + 1
    if a == b:
        return 0
    if la == 0:
        return lb
    if lb == 0:
        return la
    prev = list(range(lb + 1))
    for i, ca in enumerate(a, start=1):
        curr = [i] + [0] * lb
        row_min = i
        for j, cb in enumerate(b, start=1):
            cost = 0 if ca == cb else 1
            val = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
            curr[j] = val
            if val < row_min:
                row_min = val
        if row_min > max_dist:
            return max_dist + 1
        prev = curr
    return prev[lb]


def service_category_for_route(route_short_name: str, route_desc: str) -> str:
    desc = (route_desc or "").lower()
    short = (route_short_name or "").upper()
    if "vayu vajra" in desc or short.startswith("KIA"):
        return "vayu_vajra"
    if "vajra" in desc or short.startswith("V-"):
        return "vajra"
    if "feeder" in desc or short.startswith("MF"):
        return "feeder"
    return "ordinary"


class DatabaseStore:
    """Thread-safe read helper over bmtc.db with lightweight in-memory caches."""

    def __init__(
        self,
        db_path: Path,
        fares_fallback_path: Path | None = None,
        holidays: frozenset[str] = frozenset(),
        aliases_path: Path | None = None,
    ) -> None:
        self.db_path = db_path
        self.holidays = holidays
        self.aliases_path = aliases_path or (
            Path(__file__).resolve().parents[1] / "docs" / "aliases.json"
        )
        self._fares_fallback: dict[str, Any] = {}
        if fares_fallback_path and fares_fallback_path.exists():
            with open(fares_fallback_path, "r", encoding="utf-8") as f:
                self._fares_fallback = json.load(f)

        self._stops_geojson_bytes: bytes | None = None
        self._stops_mtime: float | None = None
        self._route_meta_map: dict[str, dict[str, Any]] | None = None
        self._route_rows: list[tuple[str, int, str, str, str, str, str]] | None = None
        self._stop_rows: list[tuple[str, int, str, str, str, str, float, float]] | None = None
        self._stop_by_id: dict[str, dict[str, Any]] | None = None
        self._stop_by_idx: list[dict[str, Any]] | None = None
        self._calendar_rows: list[dict[str, Any]] | None = None
        self._trip_headsigns: dict[str, str] | None = None
        self._variant_headsigns: dict[tuple[str, int], str] | None = None
        self._stop_name_kn_by_en: dict[str, str] | None = None
        self._stop_route_counts: dict[str, int] = {}
        self._stop_area_hint: dict[str, str] = {}
        self._stop_trigrams: dict[str, list[int]] = {}
        self._alias_lookup: dict[str, list[tuple[str, str, int]]] = {}
        self._route_stops_cache: dict[tuple[str, int], list[dict[str, Any]]] = {}
        self._route_ids_by_short: dict[str, list[str]] = {}
        self._route_ids_by_norm: dict[str, list[str]] = {}
        self._routes_kn_derived_count: int = 0
        self._tls = threading.local()
        self._conn_lock = threading.Lock()
        self._open_conns: list[sqlite3.Connection] = []

    def close_connections(self) -> None:
        with self._conn_lock:
            for c in self._open_conns:
                try:
                    c.close()
                except Exception:
                    pass
            self._open_conns.clear()
        self._tls = threading.local()

    def connect(self) -> sqlite3.Connection:
        if not self.db_path.exists():
            raise FileNotFoundError(f"Database not found: {self.db_path}")
        mtime_ns = self.db_path.stat().st_mtime_ns
        cached_conn = getattr(self._tls, "conn", None)
        cached_mtime = getattr(self._tls, "mtime_ns", None)
        if cached_conn is not None and cached_mtime == mtime_ns:
            return cached_conn
        if cached_conn is not None:
            try:
                cached_conn.close()
            except Exception:
                pass
        conn = sqlite3.connect(
            f"file:{self.db_path}?mode=ro",
            uri=True,
            timeout=5.0,
            check_same_thread=False,
        )
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA mmap_size=536870912")
            conn.execute("PRAGMA cache_size=-32000")
            conn.execute("PRAGMA temp_store=MEMORY")
        except sqlite3.Error:
            pass
        self._tls.conn = conn
        self._tls.mtime_ns = mtime_ns
        with self._conn_lock:
            self._open_conns.append(conn)
        return conn

    def _ensure_caches(self) -> None:
        if not self.db_path.exists():
            return
        mtime = self.db_path.stat().st_mtime
        if self._stops_mtime == mtime and self._route_meta_map is not None:
            return
        with self.connect() as conn:
            routes = conn.execute(
                """
                SELECT route_id, route_idx, route_short_name, route_long_name,
                       route_long_name_kn, route_desc
                FROM routes
                """
            ).fetchall()
            self._route_meta_map = {}
            self._route_rows = []
            for r in routes:
                rid = r["route_id"]
                raw_short = (r["route_short_name"] or "").strip()
                short = "Route not in timetable" if (not raw_short or looks_like_raw_id(raw_short)) else raw_short
                long_en = r["route_long_name"] or ""
                if looks_like_raw_id(long_en):
                    long_en = ""
                long_kn = r["route_long_name_kn"] or ""
                raw_desc = r["route_desc"] or ""
                desc = sanitize_route_desc(raw_desc)
                self._route_meta_map[rid] = {
                    "route_id": rid,
                    "route_idx": int(r["route_idx"]),
                    "route_short_name": short,
                    "route_long_name": long_en,
                    "route_long_name_kn": long_kn or None,
                    "route_long_name_kn_derived": False,
                    "route_desc": desc,
                    "service_category": service_category_for_route(short, raw_desc),
                }
                self._route_rows.append(
                    (rid, int(r["route_idx"]), short, long_en, long_kn, desc, _norm(short))
                )

            stops = conn.execute(
                """
                SELECT stop_id, stop_idx, stop_code, stop_name, stop_name_kn,
                       stop_lat, stop_lon
                FROM stops
                ORDER BY stop_idx ASC
                """
            ).fetchall()
            self._stop_rows = []
            self._stop_by_id = {}
            self._stop_by_idx = []
            features = []
            for s in stops:
                sid = s["stop_id"]
                sidx = int(s["stop_idx"])
                scode = s["stop_code"] or ""
                sname = s["stop_name"]
                sname_kn = s["stop_name_kn"] or ""
                slat = float(s["stop_lat"])
                slon = float(s["stop_lon"])
                obj = {
                    "stop_id": sid,
                    "stop_idx": sidx,
                    "stop_code": scode,
                    "stop_name": sname,
                    "stop_name_kn": sname_kn or None,
                    "lat": slat,
                    "lon": slon,
                }
                self._stop_by_id[sid] = obj
                self._stop_by_idx.append(obj)
                self._stop_rows.append(
                    (sid, sidx, scode, sname, sname_kn, _norm(sname), slat, slon)
                )
                props: dict[str, Any] = {"id": sid, "name": sname}
                if sname_kn:
                    props["name_kn"] = sname_kn
                features.append(
                    {
                        "type": "Feature",
                        "geometry": {
                            "type": "Point",
                            "coordinates": [round(slon, 5), round(slat, 5)],
                        },
                        "properties": props,
                    }
                )

            cals = conn.execute("SELECT * FROM calendar").fetchall()
            self._calendar_rows = [dict(c) for c in cals]

            self._stop_name_kn_by_en = {
                s["stop_name"].strip().lower(): s["stop_name_kn"]
                for s in self._stop_by_id.values()
                if s.get("stop_name") and s.get("stop_name_kn")
            }

            self._variant_headsigns = {}
            has_rv = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='route_variants'"
            ).fetchone()
            if has_rv:
                for rv in conn.execute(
                    "SELECT route_id, direction_id, trip_headsign FROM route_variants WHERE COALESCE(trip_headsign,'') != ''"
                ):
                    key = (rv[0], int(rv[1] or 0))
                    if key not in self._variant_headsigns:
                        self._variant_headsigns[key] = str(rv[2]).strip()

            self._trip_headsigns = {}
            for tr in conn.execute(
                "SELECT trip_id, trip_headsign FROM trips WHERE COALESCE(trip_headsign,'') != ''"
            ):
                self._trip_headsigns[str(tr[0])] = str(tr[1]).strip()

            # Build route endpoint Kannada display names where GTFS has none
            derived_endpoints: dict[str, tuple[int, int, str, int, str]] = {}
            has_rs = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='route_stops'"
            ).fetchone()
            if has_rs:
                for rs_row in conn.execute(
                    "SELECT route_id, direction_id, stop_id, stop_sequence FROM route_stops"
                ):
                    rid_rs = rs_row[0]
                    dir_rs = int(rs_row[1] or 0)
                    sid_rs = rs_row[2]
                    seq_rs = int(rs_row[3] or 0)
                    cur = derived_endpoints.get(rid_rs)
                    if cur is None:
                        derived_endpoints[rid_rs] = (dir_rs, seq_rs, sid_rs, seq_rs, sid_rs)
                    else:
                        c_dir, min_seq, min_sid, max_seq, max_sid = cur
                        if dir_rs == 0 and c_dir != 0:
                            derived_endpoints[rid_rs] = (0, seq_rs, sid_rs, seq_rs, sid_rs)
                        elif dir_rs == c_dir:
                            if seq_rs < min_seq:
                                min_seq, min_sid = seq_rs, sid_rs
                            if seq_rs > max_seq:
                                max_seq, max_sid = seq_rs, sid_rs
                            derived_endpoints[rid_rs] = (c_dir, min_seq, min_sid, max_seq, max_sid)

            derived_count = 0
            by_short: dict[str, list[str]] = {}
            by_norm: dict[str, list[str]] = {}
            new_route_rows: list[tuple[str, int, str, str, str, str, str]] = []
            for rid, ridx, short, long_en, long_kn, desc, short_norm in self._route_rows:
                rmeta = self._route_meta_map[rid]
                if not long_kn:
                    ep = derived_endpoints.get(rid)
                    if ep is not None:
                        s_first = self._stop_by_id.get(ep[2])
                        s_last = self._stop_by_id.get(ep[4])
                        kn_first = (s_first or {}).get("stop_name_kn")
                        kn_last = (s_last or {}).get("stop_name_kn")
                        if kn_first and kn_last:
                            derived_kn = (
                                kn_first if kn_first == kn_last else f"{kn_first} - {kn_last}"
                            )
                            rmeta["route_long_name_kn"] = derived_kn
                            rmeta["route_long_name_kn_derived"] = True
                            long_kn = derived_kn
                            derived_count += 1
                new_route_rows.append((rid, ridx, short, long_en, long_kn, desc, short_norm))
                by_short.setdefault(short.strip().upper(), []).append(rid)
                if short_norm:
                    by_norm.setdefault(short_norm, []).append(rid)

            for rids in by_short.values():
                rids.sort(key=lambda r: (1 if r.startswith("BMTC-API:") else 0, len(r), r))
            for rids in by_norm.values():
                rids.sort(key=lambda r: (1 if r.startswith("BMTC-API:") else 0, len(r), r))
            self._route_rows = new_route_rows
            self._routes_kn_derived_count = derived_count
            self._route_ids_by_short = by_short
            self._route_ids_by_norm = by_norm

            # Precompute stop route counts (for tie-breaking hub importance) and trigram index
            self._stop_route_counts = {}
            if has_rs:
                for sid_c, rcnt in conn.execute(
                    "SELECT stop_id, COUNT(DISTINCT route_id) FROM route_stops GROUP BY stop_id"
                ):
                    self._stop_route_counts[str(sid_c)] = int(rcnt)

            self._stop_trigrams = {}
            for idx_s, (_sid, _sidx, _sc, _sname, _skn, snorm, _la, _lo) in enumerate(self._stop_rows or []):
                for tri in _trigrams(snorm):
                    self._stop_trigrams.setdefault(tri, []).append(idx_s)
                for tok in _TOKEN_RE.findall(_sname.lower()):
                    tn = _norm(tok)
                    if len(tn) >= 3:
                        for tri in _trigrams(tn):
                            bucket = self._stop_trigrams.setdefault(tri, [])
                            if not bucket or bucket[-1] != idx_s:
                                bucket.append(idx_s)

            # Load verified hub aliases (docs/aliases.json)
            self._alias_lookup = {}
            self._stop_area_hint = {}
            if self.aliases_path and self.aliases_path.exists():
                try:
                    alias_cfg = json.loads(self.aliases_path.read_text(encoding="utf-8"))
                    for grp in alias_cfg.get("groups", []):
                        canonical = str(grp.get("canonical") or "").strip().lower()
                        secondaries = [str(x).strip().lower() for x in grp.get("secondary", []) if str(x).strip()]
                        hint = str(grp.get("area_hint") or "").strip()
                        targets: list[tuple[str, str, int]] = []
                        if canonical:
                            targets.append((canonical, hint, 0))
                        for sec in secondaries:
                            targets.append((sec, hint, 1))
                        for raw_a in grp.get("aliases", []):
                            al = str(raw_a).strip().lower()
                            an = _norm(al)
                            if al:
                                self._alias_lookup.setdefault(al, []).extend(targets)
                            if an and an != al:
                                self._alias_lookup.setdefault(an, []).extend(targets)
                        # Assign verified area hints on matching stops
                        if hint and self._stop_by_id:
                            for sid_h, s_obj in self._stop_by_id.items():
                                nm_l = s_obj["stop_name"].lower()
                                if (canonical and canonical in nm_l) or any(s in nm_l for s in secondaries):
                                    self._stop_area_hint[sid_h] = hint
                except Exception:
                    pass

            payload = {"type": "FeatureCollection", "features": features}
            self._stops_geojson_bytes = json.dumps(
                payload, separators=(",", ":"), ensure_ascii=False
            ).encode("utf-8")
            self._route_stops_cache.clear()
            self._stops_mtime = mtime

    def health_check(self) -> bool:
        try:
            with self.connect() as conn:
                conn.execute("SELECT 1 FROM stops LIMIT 1").fetchone()
            return True
        except Exception:
            return False

    def get_stops_geojson_bytes(self) -> bytes:
        self._ensure_caches()
        if self._stops_geojson_bytes is None:
            return b'{"type":"FeatureCollection","features":[]}'
        return self._stops_geojson_bytes

    def get_stop(self, stop_id: str) -> dict[str, Any] | None:
        self._ensure_caches()
        return (self._stop_by_id or {}).get(stop_id)

    def get_stop_by_idx(self, stop_idx: int) -> dict[str, Any] | None:
        self._ensure_caches()
        if self._stop_by_idx and 0 <= stop_idx < len(self._stop_by_idx):
            return self._stop_by_idx[stop_idx]
        return None

    def get_route_meta(self, route_id: str) -> dict[str, Any] | None:
        self._ensure_caches()
        if not self._route_meta_map:
            return None
        if route_id in self._route_meta_map:
            return self._route_meta_map[route_id]
        base = route_id.split("~", 1)[0]
        return self._route_meta_map.get(base)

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

    def get_route_ordered_stops(
        self, route_id: str, direction_id: int
    ) -> list[dict[str, Any]]:
        if not self.db_path.exists():
            return []
        self._ensure_caches()
        key = (route_id, direction_id)
        cached = self._route_stops_cache.get(key)
        if cached is not None:
            return cached
        with self.connect() as conn:
            rows = conn.execute(
                """
                SELECT rs.stop_sequence, rs.shape_dist_traveled,
                       s.stop_id, s.stop_code, s.stop_name, s.stop_name_kn,
                       s.stop_lat, s.stop_lon
                FROM route_stops rs
                JOIN stops s ON s.stop_id = rs.stop_id
                WHERE rs.route_id = ? AND rs.direction_id = ?
                ORDER BY rs.stop_sequence ASC
                """,
                (route_id, direction_id),
            ).fetchall()
            out = [
                {
                    "stop_sequence": int(r["stop_sequence"]),
                    "stop_id": r["stop_id"],
                    "stop_code": r["stop_code"] or "",
                    "stop_name": r["stop_name"],
                    "stop_name_kn": r["stop_name_kn"],
                    "lat": float(r["stop_lat"]),
                    "lon": float(r["stop_lon"]),
                    "shape_dist_traveled": float(r["shape_dist_traveled"])
                    if r["shape_dist_traveled"] is not None
                    else None,
                }
                for r in rows
            ]
        self._route_stops_cache[key] = out
        return out

    def resolve_destination(
        self,
        trip_id: str | None,
        route_id: str | None,
        direction_id: int | None,
        ordered_stops: list[dict[str, Any]],
    ) -> tuple[str, str | None]:
        """Return (destination_en, destination_kn_or_None) per trip_headsign -> last stop -> Not available."""
        self._ensure_caches()
        dest_en: str | None = None
        if trip_id and self._trip_headsigns:
            dest_en = self._trip_headsigns.get(trip_id)
        if not dest_en and route_id and self._variant_headsigns:
            if direction_id is not None:
                dest_en = self._variant_headsigns.get((route_id, int(direction_id)))
            else:
                dest_en = self._variant_headsigns.get((route_id, 0)) or self._variant_headsigns.get((route_id, 1))
        if not dest_en and ordered_stops:
            last_name = ordered_stops[-1].get("stop_name")
            if isinstance(last_name, str) and last_name.strip():
                dest_en = last_name.strip()
        if not dest_en:
            return "Not available", None

        dest_kn: str | None = None
        if ordered_stops:
            last_en = str(ordered_stops[-1].get("stop_name") or "").strip().lower()
            if last_en and last_en == dest_en.strip().lower():
                dest_kn = ordered_stops[-1].get("stop_name_kn")
        if not dest_kn and self._stop_name_kn_by_en:
            dest_kn = self._stop_name_kn_by_en.get(dest_en.strip().lower())
        return dest_en, dest_kn

    def get_active_service_ids(self, target_date: date) -> set[str]:
        """Return GTFS service_ids active on target_date (respecting holidays -> Sunday)."""
        self._ensure_caches()
        cals = self._calendar_rows or []
        if not cals:
            return set()
        ymd = target_date.strftime("%Y%m%d")
        is_holiday = ymd in self.holidays
        col = "sunday" if is_holiday else _WEEKDAY_COLS[target_date.weekday()]

        in_range = [
            c["service_id"]
            for c in cals
            if int(c.get(col, 0)) == 1
            and (not c["start_date"] or c["start_date"] <= ymd)
            and (not c["end_date"] or ymd <= c["end_date"])
        ]
        if in_range:
            return set(in_range)
        # Graceful fallback outside feed date horizon: match weekday/Sunday pattern
        return {c["service_id"] for c in cals if int(c.get(col, 0)) == 1}

    def search(
        self,
        query: str,
        limit: int = 8,
        lat: float | None = None,
        lon: float | None = None,
    ) -> dict[str, list[dict[str, Any]]]:
        q = query.strip()
        if not q:
            return {"stops": [], "routes": []}
        self._ensure_caches()
        with self.connect() as conn:
            stops = self._search_stops(conn, q, limit, lat=lat, lon=lon)
            routes = self._search_routes(conn, q, limit)
        return {"stops": stops, "routes": routes}

    def _build_fts_query(self, q: str) -> str | None:
        tokens = _TOKEN_RE.findall(q)
        if not tokens:
            return None
        return " ".join(f'"{tok}"*' for tok in tokens[:5])

    def _infer_area_hint(self, stop_id: str, stop_name: str) -> str:
        cached = self._stop_area_hint.get(stop_id)
        if cached:
            return cached
        if "(" in stop_name and ")" in stop_name:
            inner = stop_name.split("(", 1)[1].split(")", 1)[0].strip()
            if inner:
                return inner
        parts = [w for w in stop_name.split() if len(w) > 2]
        if len(parts) >= 2:
            return " ".join(parts[-2:])
        return "Bengaluru"

    def _search_stops(
        self,
        conn: sqlite3.Connection,
        q: str,
        limit: int,
        lat: float | None = None,
        lon: float | None = None,
    ) -> list[dict[str, Any]]:
        q_raw = q.strip()
        q_lower = q_raw.lower()
        q_norm = _norm(q_raw)
        q_clean = _clean_stop_query(q_raw)
        q_clean_lower = q_clean.lower()
        q_clean_norm = _norm(q_clean)
        scored: dict[str, tuple[tuple[int, int, int, int, str], dict[str, Any]]] = {}

        def add_candidate(
            stop_id: str,
            stop_code: str,
            stop_name: str,
            stop_name_kn: str | None,
            slat: float,
            slon: float,
            tier: int,
            subrank: int = 0,
        ) -> None:
            rcnt = self._stop_route_counts.get(stop_id, 0)
            dist_pen = (
                int(round(haversine_m(lat, lon, slat, slon) / 3000.0))
                if (lat is not None and lon is not None)
                else 0
            )
            key = (tier, subrank + dist_pen, -rcnt, len(stop_name), stop_name.lower())
            existing = scored.get(stop_id)
            if existing is None or key < existing[0]:
                scored[stop_id] = (
                    key,
                    {
                        "stop_id": stop_id,
                        "stop_code": stop_code,
                        "stop_name": stop_name,
                        "stop_name_kn": stop_name_kn,
                        "lat": slat,
                        "lon": slon,
                        "route_count": rcnt,
                        "area_hint": self._infer_area_hint(stop_id, stop_name),
                    },
                )

        # 0) Verified hub aliases (e.g. Majestic, KBS, Whitefield, KIA, KR Market, YPR, Kannada hubs)
        alias_hits: list[tuple[str, str, int, bool]] = []
        for k in (q_lower, q_norm, q_clean_lower, q_clean_norm):
            if k and k in self._alias_lookup:
                alias_hits.extend((t[0], t[1], t[2], True) for t in self._alias_lookup[k])
        if not alias_hits and len(q_clean_lower) >= 3:
            for ak, targets in self._alias_lookup.items():
                if ak.startswith(q_clean_lower) or (q_clean_norm and ak.startswith(q_clean_norm)):
                    alias_hits.extend((t[0], t[1], t[2] + 1, False) for t in targets)
        if alias_hits and self._stop_rows:
            for target_l, _hint, arank, is_exact_alias in alias_hits[:8]:
                for sid, _sidx, scode, sname, sname_kn, _snorm, slat, slon in self._stop_rows:
                    snl = sname.lower()
                    if snl == target_l:
                        tier = 0 if is_exact_alias else 1
                        add_candidate(sid, scode, sname, sname_kn or None, slat, slon, tier, 1 + arank)
                    elif target_l in snl:
                        add_candidate(sid, scode, sname, sname_kn or None, slat, slon, 2, 1 + arank * 2)

        # 1) Direct SQL exact / prefix / Kannada LIKE match on both raw & suffix-cleaned query
        queries_to_probe = [(q_lower, q_raw)]
        if q_clean_lower != q_lower:
            queries_to_probe.append((q_clean_lower, q_clean))
        for ql, qr in queries_to_probe:
            rows = conn.execute(
                """
                SELECT stop_id, stop_code, stop_name, stop_name_kn, stop_lat, stop_lon
                FROM stops
                WHERE LOWER(stop_name) = ? OR stop_code = ?
                   OR LOWER(stop_name) LIKE ?
                   OR stop_name_kn LIKE ?
                   OR REPLACE(COALESCE(stop_name_kn, ''), '.', ' ') LIKE ?
                   OR REPLACE(REPLACE(COALESCE(stop_name_kn, ''), '.', ''), ' ', '') LIKE ?
                LIMIT 50
                """,
                (ql, qr, f"{ql}%", f"%{qr}%", f"%{qr}%", f"%{qr.replace(' ', '')}%"),
            ).fetchall()
            for r in rows:
                sname = r["stop_name"]
                scode = r["stop_code"] or ""
                snl = sname.lower()
                if snl == ql or scode == qr:
                    tier = 0
                elif snl.startswith(ql):
                    tier = 1
                else:
                    tier = 2
                add_candidate(
                    r["stop_id"],
                    scode,
                    sname,
                    r["stop_name_kn"],
                    float(r["stop_lat"]),
                    float(r["stop_lon"]),
                    tier,
                    0,
                )

        # 2) FTS5 word-prefix search
        fts_q = self._build_fts_query(q_clean if q_clean else q_raw)
        if fts_q:
            try:
                fts_rows = conn.execute(
                    """
                    SELECT s.stop_id, s.stop_code, s.stop_name, s.stop_name_kn,
                           s.stop_lat, s.stop_lon
                    FROM stops_fts f
                    JOIN stops s ON s.stop_id = f.stop_id
                    WHERE stops_fts MATCH ?
                    ORDER BY bm25(stops_fts)
                    LIMIT 40
                    """,
                    (fts_q,),
                ).fetchall()
                for idx, r in enumerate(fts_rows):
                    sname = r["stop_name"]
                    snl = sname.lower()
                    if any(w.startswith(q_clean_lower) for w in _TOKEN_RE.findall(snl)):
                        tier = 2
                    else:
                        tier = 3
                    add_candidate(
                        r["stop_id"],
                        r["stop_code"] or "",
                        sname,
                        r["stop_name_kn"],
                        float(r["stop_lat"]),
                        float(r["stop_lon"]),
                        tier,
                        idx // 5,
                    )
            except sqlite3.OperationalError:
                pass

        # 3) Fast trigram-indexed fuzzy matching (single & multi-word typos, edit distance <= 2)
        probe_norm = q_clean_norm or q_norm
        q_words = [w for w in _TOKEN_RE.findall(q_clean_lower) if len(w) >= 3]
        if not q_words and len(probe_norm) >= 3:
            q_words = [probe_norm]
        if len(scored) < limit and q_words and self._stop_rows:
            tri_counts: dict[int, int] = {}
            for qw in q_words[:4]:
                for tri in _trigrams(qw):
                    for sidx_pos in self._stop_trigrams.get(tri, ()):
                        tri_counts[sidx_pos] = tri_counts.get(sidx_pos, 0) + 1
            if len(probe_norm) >= 3 and len(q_words) > 1:
                for tri in _trigrams(probe_norm):
                    for sidx_pos in self._stop_trigrams.get(tri, ()):
                        tri_counts[sidx_pos] = tri_counts.get(sidx_pos, 0) + 1

            top_positions = (
                [pos for pos, _cnt in sorted(tri_counts.items(), key=lambda x: -x[1])[:240]]
                if tri_counts
                else []
            )

            for pos in top_positions:
                sid, _sidx, scode, sname, sname_kn, snorm, slat, slon = self._stop_rows[pos]
                if sid in scored:
                    continue
                if probe_norm in snorm:
                    add_candidate(sid, scode, sname, sname_kn or None, slat, slon, 3, 2)
                    continue
                stop_words = [w for w in _TOKEN_RE.findall(sname.lower()) if len(w) >= 3]
                if not stop_words:
                    continue
                total_edits = 0
                matched_all = True
                for qw in q_words[:3]:
                    # Allow up to 3 edits for long words >= 8 (e.g. 'marthalli' -> 'marathahalli'),
                    # 2 edits for >= 5 ('hebbl' -> 'hebbala'), and exact/1 edit for shorter tokens.
                    max_e = 3 if len(qw) >= 8 else (2 if len(qw) >= 5 else 1)
                    best_e = max_e + 1
                    for sw in stop_words:
                        if abs(len(sw) - len(qw)) <= max_e:
                            d = _bounded_edit_distance(qw, sw, max_e)
                            if d < best_e:
                                best_e = d
                                if d == 0:
                                    break
                    if best_e > max_e:
                        matched_all = False
                        break
                    total_edits += best_e
                if matched_all and total_edits <= 4:
                    add_candidate(
                        sid, scode, sname, sname_kn or None, slat, slon, 4, total_edits * 3
                    )
                elif len(probe_norm) >= 5 and abs(len(snorm) - len(probe_norm)) <= 2:
                    d_norm = _bounded_edit_distance(probe_norm, snorm, 2)
                    if d_norm <= 2:
                        add_candidate(
                            sid, scode, sname, sname_kn or None, slat, slon, 4, d_norm * 3 + 1
                        )

        ordered = sorted(scored.values(), key=lambda x: x[0])
        return [item[1] for item in ordered[:limit]]

    def _search_routes(
        self, conn: sqlite3.Connection, q: str, limit: int
    ) -> list[dict[str, Any]]:
        q_lower = q.lower().strip()
        q_norm = _norm(q)
        scored: dict[str, tuple[tuple[int, int, int, str], dict[str, Any]]] = {}

        def add_candidate(
            route_id: str,
            short_name: str,
            long_name: str,
            long_name_kn: str | None,
            route_desc: str,
            tier: int,
            subrank: int = 0,
        ) -> None:
            # Prefer BMTC: canonical entries over duplicate BMTC-API: entries
            api_penalty = 1 if route_id.startswith("BMTC-API:") else 0
            key = (tier, subrank, api_penalty, short_name.lower())
            existing = scored.get(route_id)
            if existing is None or key < existing[0]:
                meta = (self._route_meta_map or {}).get(route_id)
                resolved_kn = long_name_kn or (meta.get("route_long_name_kn") if meta else None)
                derived_kn = bool(meta.get("route_long_name_kn_derived")) if meta and not long_name_kn and resolved_kn else False
                scored[route_id] = (
                    key,
                    {
                        "route_id": route_id,
                        "route_short_name": short_name,
                        "route_long_name": long_name,
                        "route_long_name_kn": resolved_kn,
                        "route_long_name_kn_derived": derived_kn,
                        "route_desc": route_desc,
                        "bus_type": service_category_for_route(short_name, route_desc),
                    },
                )

        rows = conn.execute(
            """
            SELECT route_id, route_short_name, route_long_name, route_long_name_kn, route_desc
            FROM routes
            WHERE LOWER(route_short_name) = ?
               OR LOWER(route_short_name) LIKE ?
            LIMIT 50
            """,
            (q_lower, f"{q_lower}%"),
        ).fetchall()
        for r in rows:
            short = r["route_short_name"]
            sl = short.lower()
            if sl == q_lower:
                tier = 0
            elif sl.startswith(f"{q_lower}-") or sl.startswith(f"{q_lower} "):
                tier = 2
            else:
                tier = 3
            add_candidate(
                r["route_id"],
                short,
                r["route_long_name"] or "",
                r["route_long_name_kn"],
                r["route_desc"] or "",
                tier,
                len(short),
            )

        # Normalized & bare-series route matching (500ca / 500 CA / kbs3a / g4 / v-335e / 500)
        alt_no_v = q_norm[1:] if len(q_norm) >= 3 and q_norm.startswith("v") else None
        alt_with_v = f"v{q_norm}" if (q_norm and not q_norm.startswith("v")) else None
        is_bare_num = q_norm.isdigit() and 1 <= len(q_norm) <= 4
        if q_norm and self._route_rows:
            for rid, _ridx, short, long_en, long_kn, desc, short_norm in self._route_rows:
                short_u = short.upper()
                if short_norm == q_norm:
                    add_candidate(
                        rid, short, long_en, long_kn or None, desc, 1, len(short)
                    )
                elif is_bare_num and (
                    short_u == q_norm
                    or short_u.startswith(f"{q_norm}-")
                    or short_u.startswith(f"{q_norm} ")
                ):
                    add_candidate(
                        rid, short, long_en, long_kn or None, desc, 2, len(short)
                    )
                elif is_bare_num and short_u.startswith(f"V-{q_norm}"):
                    add_candidate(
                        rid, short, long_en, long_kn or None, desc, 3, len(short) + 10
                    )
                elif short_norm.startswith(q_norm):
                    add_candidate(
                        rid, short, long_en, long_kn or None, desc, 3, len(short)
                    )
                elif alt_no_v and short_norm == alt_no_v:
                    add_candidate(
                        rid, short, long_en, long_kn or None, desc, 3, len(short)
                    )
                elif alt_with_v and short_norm == alt_with_v:
                    add_candidate(
                        rid, short, long_en, long_kn or None, desc, 3, len(short)
                    )
                elif long_kn and q in long_kn:
                    add_candidate(
                        rid, short, long_en, long_kn, desc, 5, len(short)
                    )

        fts_q = self._build_fts_query(q)
        if fts_q:
            try:
                fts_rows = conn.execute(
                    """
                    SELECT r.route_id, r.route_short_name, r.route_long_name,
                           r.route_long_name_kn, r.route_desc
                    FROM routes_fts f
                    JOIN routes r ON r.route_id = f.route_id
                    WHERE routes_fts MATCH ?
                    ORDER BY bm25(routes_fts, 10.0, 2.0, 2.0, 1.0)
                    LIMIT 30
                    """,
                    (fts_q,),
                ).fetchall()
                for idx, r in enumerate(fts_rows):
                    short = r["route_short_name"]
                    tier = 4 if q_lower in short.lower() else 5
                    add_candidate(
                        r["route_id"],
                        short,
                        r["route_long_name"] or "",
                        r["route_long_name_kn"],
                        r["route_desc"] or "",
                        tier,
                        idx + len(short),
                    )
            except sqlite3.OperationalError:
                pass

        if len(scored) < limit and 3 <= len(q_norm) <= 10 and self._route_rows:
            max_edits = 1 if len(q_norm) <= 5 else 2
            for rid, _ridx, short, long_en, long_kn, desc, short_norm in self._route_rows:
                if rid in scored:
                    continue
                if q_norm in short_norm:
                    add_candidate(
                        rid, short, long_en, long_kn or None, desc, 6, len(short)
                    )
                    continue
                if abs(len(short_norm) - len(q_norm)) <= max_edits:
                    d = _bounded_edit_distance(q_norm, short_norm, max_edits)
                    if d <= max_edits:
                        add_candidate(
                            rid,
                            short,
                            long_en,
                            long_kn or None,
                            desc,
                            7,
                            d * 100 + len(short),
                        )
                        continue

        # Deduplicate duplicate routes that share exact (route_short_name, route_long_name)
        ordered = sorted(scored.values(), key=lambda x: x[0])
        deduped: list[dict[str, Any]] = []
        seen_signatures: set[tuple[str, str]] = set()
        for _key, item in ordered:
            sig = (item["route_short_name"].strip().upper(), item["route_long_name"].strip().lower())
            if sig in seen_signatures:
                continue
            seen_signatures.add(sig)
            deduped.append(item)
            if len(deduped) >= limit:
                break
        return deduped

    def get_route_detail(
        self, route_id: str, target_date: date | None = None
    ) -> dict[str, Any] | None:
        self._ensure_caches()
        base_id = route_id.split("~", 1)[0]
        if target_date is None:
            target_date = datetime.now(_IST).date()
        active_services = self.get_active_service_ids(target_date)

        with self.connect() as conn:
            route = conn.execute(
                """
                SELECT route_id, route_short_name, route_long_name,
                       route_long_name_kn, route_desc, route_type
                FROM routes
                WHERE route_id = ? OR route_id = ?
                LIMIT 1
                """,
                (route_id, base_id),
            ).fetchone()
            if route is None:
                return None

            canonical_id = route["route_id"]
            short_name = route["route_short_name"]
            base_short = short_name.split(" ", 1)[0]

            # Gather sibling route variants (same base route number, deduplicated by short_name + long_name)
            sibling_rows = conn.execute(
                """
                SELECT route_id, route_short_name, route_long_name, route_desc
                FROM routes
                WHERE route_short_name = ? OR route_short_name LIKE ?
                ORDER BY LENGTH(route_short_name) ASC, route_id ASC
                LIMIT 24
                """,
                (base_short, f"{base_short} %"),
            ).fetchall()

            related_variants: list[dict[str, Any]] = []
            seen_rel: set[tuple[str, str]] = set()
            for sr in sibling_rows:
                sig = (sr["route_short_name"].strip(), (sr["route_long_name"] or "").strip())
                if sig in seen_rel and sr["route_id"] != canonical_id:
                    continue
                seen_rel.add(sig)
                related_variants.append(
                    {
                        "route_id": sr["route_id"],
                        "route_short_name": sr["route_short_name"],
                        "route_long_name": sr["route_long_name"] or "",
                        "route_desc": sanitize_route_desc(sr["route_desc"]),
                    }
                )

            variants = conn.execute(
                """
                SELECT rv.direction_id, rv.shape_id, rv.sample_trip_id, rv.trip_headsign,
                       rv.trip_count, sh.coords_json
                FROM route_variants rv
                LEFT JOIN shapes sh ON sh.shape_id = rv.shape_id
                WHERE rv.route_id = ?
                ORDER BY rv.direction_id ASC, rv.trip_count DESC
                """,
                (canonical_id,),
            ).fetchall()

            by_direction: dict[int, sqlite3.Row] = {}
            for v in variants:
                d = int(v["direction_id"])
                if d not in by_direction:
                    by_direction[d] = v

            shapes_out: list[dict[str, Any]] = []
            directions_out: list[dict[str, Any]] = []
            min_lon, min_lat, max_lon, max_lat = 180.0, 90.0, -180.0, -90.0

            for d_id, v in sorted(by_direction.items()):
                coords: list[list[float]] = (
                    json.loads(v["coords_json"]) if v["coords_json"] else []
                )
                for lon, lat in coords:
                    min_lon = min(min_lon, lon)
                    max_lon = max(max_lon, lon)
                    min_lat = min(min_lat, lat)
                    max_lat = max(max_lat, lat)

                if coords:
                    shapes_out.append(
                        {
                            "shape_id": v["shape_id"],
                            "direction_id": d_id,
                            "headsign": v["trip_headsign"] or "",
                            "coordinates": coords,
                        }
                    )

                stop_rows = conn.execute(
                    """
                    SELECT st.stop_sequence, s.stop_id, s.stop_code, s.stop_name,
                           s.stop_name_kn, s.stop_lat, s.stop_lon
                    FROM stop_times st
                    JOIN stops s ON s.stop_id = st.stop_id
                    WHERE st.trip_id = ?
                    ORDER BY st.stop_sequence ASC
                    """,
                    (v["sample_trip_id"],),
                ).fetchall()

                ordered_stops = []
                for sr in stop_rows:
                    slon = float(sr["stop_lon"])
                    slat = float(sr["stop_lat"])
                    min_lon = min(min_lon, slon)
                    max_lon = max(max_lon, slon)
                    min_lat = min(min_lat, slat)
                    max_lat = max(max_lat, slat)
                    ordered_stops.append(
                        {
                            "stop_sequence": int(sr["stop_sequence"]),
                            "stop_id": sr["stop_id"],
                            "stop_code": sr["stop_code"] or "",
                            "stop_name": sr["stop_name"],
                            "stop_name_kn": sr["stop_name_kn"],
                            "lat": slat,
                            "lon": slon,
                        }
                    )

                # Compute first_bus, last_bus, frequency_min & departures from origin stop
                trip_rows = conn.execute(
                    """
                    SELECT pt.trip_id, pt.service_id, pt.start_sec
                    FROM planner_trips pt
                    JOIN planner_patterns pp ON pp.pattern_id = pt.pattern_id
                    WHERE pp.route_id = ? AND pp.direction_id = ?
                    ORDER BY pt.start_sec ASC
                    """,
                    (canonical_id, d_id),
                ).fetchall()

                active_starts = [
                    int(tr["start_sec"])
                    for tr in trip_rows
                    if not active_services or tr["service_id"] in active_services
                ]
                if not active_starts:
                    active_starts = [int(tr["start_sec"]) for tr in trip_rows]

                first_bus = format_sec_hhmm(active_starts[0]) if active_starts else None
                last_bus = format_sec_hhmm(active_starts[-1]) if active_starts else None
                freq_min = None
                if len(active_starts) >= 2:
                    gaps = [
                        (b - a) / 60.0
                        for a, b in zip(active_starts, active_starts[1:])
                        if 60 <= (b - a) <= 7200
                    ]
                    if gaps:
                        gaps.sort()
                        freq_min = round(gaps[len(gaps) // 2])

                directions_out.append(
                    {
                        "direction_id": d_id,
                        "label": "UP" if d_id == 0 else "DOWN",
                        "headsign": v["trip_headsign"] or "",
                        "shape_id": v["shape_id"],
                        "trip_count": len(active_starts),
                        "first_bus": first_bus,
                        "last_bus": last_bus,
                        "frequency_min": freq_min,
                        "departures": [format_sec_hhmm(s) for s in active_starts[:120]],
                        "stops": ordered_stops,
                    }
                )

            bbox = (
                [round(min_lon, 5), round(min_lat, 5), round(max_lon, 5), round(max_lat, 5)]
                if min_lon <= max_lon and min_lat <= max_lat
                else None
            )
            primary_stops = directions_out[0]["stops"] if directions_out else []

            canonical_meta = (self._route_meta_map or {}).get(canonical_id) or {}
            resolved_kn = route["route_long_name_kn"] or canonical_meta.get("route_long_name_kn")
            kn_derived = bool(not route["route_long_name_kn"] and resolved_kn)

            return {
                "route_id": canonical_id,
                "route_short_name": short_name,
                "route_long_name": route["route_long_name"] or "",
                "route_long_name_kn": resolved_kn,
                "route_long_name_kn_derived": kn_derived,
                "route_desc": sanitize_route_desc(route["route_desc"]),
                "bbox": bbox,
                "shapes": shapes_out,
                "directions": directions_out,
                "stops": primary_stops,
                "variants": related_variants,
            }

    def get_route_workings(
        self, route_id: str | None, route_short_name: str | None = None
    ) -> list[dict[str, Any]]:
        """Return compact active workings (variant name, stop count, trips/day) for the Bus Panel."""
        if not route_id and not route_short_name:
            return []
        self._ensure_caches()
        base_id = (route_id or "").split("~", 1)[0]
        short = (route_short_name or "").strip()
        if not short and base_id:
            meta = self._route_meta_map.get(base_id)
            if meta:
                short = meta[0]
        if not short:
            return []

        with self.connect() as conn:
            rows = conn.execute(
                """
                SELECT r.route_id, r.route_short_name, r.route_long_name,
                       rv.direction_id, rv.sample_trip_id, rv.trip_headsign, rv.trip_count
                FROM routes r
                JOIN route_variants rv ON rv.route_id = r.route_id
                WHERE r.route_id = ? OR r.route_short_name = ?
                ORDER BY (r.route_id = ?) DESC, rv.trip_count DESC
                LIMIT 12
                """,
                (base_id, short, base_id),
            ).fetchall()

            workings: list[dict[str, Any]] = []
            seen: set[tuple[str, int, str]] = set()
            for r in rows:
                st_rows = conn.execute(
                    """
                    SELECT s.stop_name
                    FROM stop_times st
                    JOIN stops s ON s.stop_id = st.stop_id
                    WHERE st.trip_id = ?
                    ORDER BY st.stop_sequence ASC
                    """,
                    (r["sample_trip_id"],),
                ).fetchall()
                stops_count = len(st_rows)
                if stops_count >= 2:
                    s_first = sanitize_stop_name(st_rows[0]["stop_name"])
                    s_last = sanitize_stop_name(st_rows[-1]["stop_name"])
                    v_name = f"{s_first} -> {s_last}"
                else:
                    v_name = str(r["trip_headsign"] or r["route_long_name"] or r["route_short_name"] or short)
                if looks_like_raw_id(v_name):
                    v_name = str(r["route_short_name"] or short)
                key = (str(r["route_id"]), int(r["direction_id"]), v_name)
                if key in seen:
                    continue
                seen.add(key)
                workings.append(
                    {
                        "route_id": str(r["route_id"]),
                        "route_short_name": str(r["route_short_name"]),
                        "direction_id": int(r["direction_id"]),
                        "variant_name": v_name,
                        "stops_count": stops_count,
                        "trips_per_day": int(r["trip_count"] or 0),
                    }
                )
            return workings[:6]

    def get_fare_chart(self) -> dict[str, Any]:
        return self._fares_fallback.get("fare_chart", {})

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
        q_clean = q.strip().lower()
        q_norm = _norm(q_clean)
        bt_filter = bus_type.strip().lower()
        ac_filter = ac.strip().lower()
        rows = self._route_rows or []
        seen: set[tuple[str, str]] = set()
        filtered: list[dict[str, Any]] = []
        for rid, _ridx, short, long_en, long_kn, desc, short_norm in rows:
            if q_clean:
                if (
                    q_clean not in short.lower()
                    and q_clean not in long_en.lower()
                    and (not long_kn or q.strip() not in long_kn)
                    and (not q_norm or q_norm not in short_norm)
                ):
                    continue
            svc_cat = service_category_for_route(short, desc)
            is_ac = svc_cat in ("ac_volvo", "vajra", "vayu_vajra")
            if bt_filter and bt_filter != "all":
                if bt_filter == "ac" and not is_ac:
                    continue
                elif bt_filter == "non_ac" and is_ac:
                    continue
                elif bt_filter not in ("ac", "non_ac") and svc_cat != bt_filter:
                    continue
            if ac_filter == "true" and not is_ac:
                continue
            if ac_filter == "false" and is_ac:
                continue
            sig = (short.strip().upper(), long_en.strip().lower())
            if sig in seen:
                continue
            seen.add(sig)
            rmeta = (self._route_meta_map or {}).get(rid) or {}
            filtered.append(
                {
                    "route_id": rid,
                    "route_short_name": short,
                    "route_long_name": long_en,
                    "route_long_name_kn": long_kn or None,
                    "route_long_name_kn_derived": bool(rmeta.get("route_long_name_kn_derived")),
                    "route_desc": desc,
                    "service_category": svc_cat,
                }
            )
        if sort == "category":
            filtered.sort(key=lambda r: (r["service_category"], len(r["route_short_name"]), r["route_short_name"].lower()))
        elif sort == "route_long_name":
            filtered.sort(key=lambda r: (r["route_long_name"].lower(), r["route_short_name"].lower()))
        else:
            filtered.sort(key=lambda r: (len(r["route_short_name"]), r["route_short_name"].lower()))
        total = len(filtered)
        return {
            "routes": filtered[offset : offset + limit],
            "total": total,
            "offset": offset,
            "limit": limit,
        }

    def _find_routes_covering_pair(
        self,
        conn: sqlite3.Connection,
        o_candidates: list[int],
        d_candidates: list[int],
        limit: int = 12,
    ) -> list[dict[str, Any]]:
        o_stop_ids = [
            self._stop_by_idx[i]["stop_id"]
            for i in o_candidates
            if self._stop_by_idx and 0 <= i < len(self._stop_by_idx)
        ]
        d_stop_ids = [
            self._stop_by_idx[i]["stop_id"]
            for i in d_candidates
            if self._stop_by_idx and 0 <= i < len(self._stop_by_idx)
        ]
        if not o_stop_ids or not d_stop_ids:
            return []
        o_ph = ",".join("?" for _ in o_stop_ids)
        d_ph = ",".join("?" for _ in d_stop_ids)
        rows = conn.execute(
            f"""
            SELECT DISTINCT r.route_id, r.route_short_name, r.route_long_name, r.route_desc
            FROM stop_routes sr1
            JOIN stop_routes sr2 ON sr2.route_id = sr1.route_id AND sr2.direction_id = sr1.direction_id
            JOIN routes r ON r.route_id = sr1.route_id
            WHERE sr1.stop_id IN ({o_ph}) AND sr2.stop_id IN ({d_ph})
            ORDER BY LENGTH(r.route_short_name), r.route_short_name
            LIMIT 40
            """,
            (*o_stop_ids, *d_stop_ids),
        ).fetchall()
        out: list[dict[str, Any]] = []
        seen_short: set[str] = set()
        for r in rows:
            sn = r["route_short_name"]
            if sn in seen_short:
                continue
            seen_short.add(sn)
            out.append(
                {
                    "route_id": r["route_id"],
                    "route_short_name": sn,
                    "route_long_name": r["route_long_name"] or "",
                    "service_category": service_category_for_route(sn, r["route_desc"] or ""),
                }
            )
            if len(out) >= limit:
                break
        return out

    def calculate_fare(
        self,
        from_stop_id: str,
        to_stop_id: str,
        service: str = "ordinary",
        route_id: str | None = None,
        passengers: int = 1,
        include_routes: bool = False,
    ) -> dict[str, Any]:
        """Lookup fare from GTFS fare_rules, or fall back cleanly to distance slabs."""
        self._ensure_caches()
        from_stop = self.get_stop(from_stop_id)
        to_stop = self.get_stop(to_stop_id)
        if from_stop is None or to_stop is None:
            raise KeyError("Stop not found")

        svc = (service or "ordinary").strip().lower()
        if svc in ("ac", "ac_volvo", "electric_a"):
            svc = "vajra"
        elif svc in ("airport", "kia", "vayu_vajra"):
            svc = "vayu_vajra"
        elif svc not in ("ordinary", "vajra", "vayu_vajra"):
            svc = "ordinary"

        o_idx = from_stop["stop_idx"]
        d_idx = to_stop["stop_idx"]
        km_straight = haversine_m(
            from_stop["lat"], from_stop["lon"], to_stop["lat"], to_stop["lon"]
        ) / 1000.0

        pax = max(1, min(10, int(passengers)))

        # If a parent station (e.g. station:silkboard) is passed, expand to nearby bay stop_idxs (<=250m)
        o_candidates = [o_idx]
        d_candidates = [d_idx]
        if from_stop_id.startswith("station:") and self._stop_rows:
            o_candidates.extend(
                sidx
                for _sid, sidx, _sc, _sn, _sk, _snm, slat, slon in self._stop_rows
                if sidx != o_idx and haversine_m(from_stop["lat"], from_stop["lon"], slat, slon) <= 250.0
            )
            o_candidates = o_candidates[:15]
        if to_stop_id.startswith("station:") and self._stop_rows:
            d_candidates.extend(
                sidx
                for _sid, sidx, _sc, _sn, _sk, _snm, slat, slon in self._stop_rows
                if sidx != d_idx and haversine_m(to_stop["lat"], to_stop["lon"], slat, slon) <= 250.0
            )
            d_candidates = d_candidates[:15]

        def finalize(
            unit_price: float,
            eff_svc: str,
            source: str,
            approx: bool,
            dist_km: float,
            note: str | None,
            routes_covering: list[dict[str, Any]],
        ) -> dict[str, Any]:
            airport_note = (
                "Airport service (KIA) — toll/zone rules may apply; reported city-hub ceiling ₹425 (GTFS lists up to ₹460 on KIA-8C)."
                if eff_svc == "vayu_vajra"
                else None
            )
            return {
                "unit_price": unit_price,
                "price": round(unit_price * pax, 2),
                "passengers": pax,
                "currency": "INR",
                "service": eff_svc,
                "source": source,
                "approximate": approx,
                "distance_km": round(dist_km, 2),
                "note": note,
                "airport_note": airport_note,
                "routes_covering": routes_covering,
            }

        with self.connect() as conn:
            routes_cov = (
                self._find_routes_covering_pair(conn, o_candidates, d_candidates)
                if include_routes
                else []
            )
            # 1. Exact route_id match in fare_rules
            if route_id:
                rmeta = self.get_route_meta(route_id)
                if rmeta is not None:
                    r_idx = rmeta["route_idx"]
                    o_ph = ",".join("?" for _ in o_candidates)
                    d_ph = ",".join("?" for _ in d_candidates)
                    row = conn.execute(
                        f"""
                        SELECT price FROM fare_rules
                        WHERE route_idx = ? AND origin_idx IN ({o_ph}) AND dest_idx IN ({d_ph})
                        LIMIT 1
                        """,
                        (r_idx, *o_candidates, *d_candidates),
                    ).fetchone()
                    if row is None:
                        row = conn.execute(
                            f"""
                            SELECT price FROM fare_rules
                            WHERE route_idx = ? AND origin_idx IN ({d_ph}) AND dest_idx IN ({o_ph})
                            LIMIT 1
                            """,
                            (r_idx, *d_candidates, *o_candidates),
                        ).fetchone()
                    if row is not None:
                        price = float(row["price"])
                        if not (km_straight < 0.5 and price > 80):
                            return finalize(
                                price,
                                rmeta["service_category"],
                                "gtfs_fare_rules",
                                False,
                                km_straight,
                                None,
                                routes_cov,
                            )

            # 2. Any route matching requested service category with an exact stop-pair rule
            o_ph = ",".join("?" for _ in o_candidates)
            d_ph = ",".join("?" for _ in d_candidates)
            rows = conn.execute(
                f"""
                SELECT fr.price, r.route_short_name, r.route_desc
                FROM fare_rules fr
                JOIN routes r ON r.route_idx = fr.route_idx
                WHERE fr.origin_idx IN ({o_ph}) AND fr.dest_idx IN ({d_ph})
                LIMIT 25
                """,
                (*o_candidates, *d_candidates),
            ).fetchall()
            matched_prices = [
                float(r["price"])
                for r in rows
                if service_category_for_route(r["route_short_name"], r["route_desc"] or "") == svc
                and not (km_straight < 0.5 and float(r["price"]) > 80)
            ]
            if matched_prices:
                matched_prices.sort()
                return finalize(
                    matched_prices[len(matched_prices) // 2],
                    svc,
                    "gtfs_fare_rules",
                    False,
                    km_straight,
                    None,
                    routes_cov,
                )

        # 3. Distance-based fallback slab from shared/fares_fallback.json
        mult = float(self._fares_fallback.get("road_distance_multiplier", 1.28))
        est_km = max(0.2, km_straight * mult)
        slabs = self._fares_fallback.get("slabs", {}).get(
            svc, [{"max_km": 999.0, "fare": 20}]
        )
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
            routes_cov,
        )

    def get_nearby_stops(
        self, lat: float, lon: float, radius_m: float = 800.0, limit: int = 12
    ) -> list[dict[str, Any]]:
        self._ensure_caches()
        deg_lat = radius_m / 110574.0
        deg_lon = radius_m / (111320.0 * max(0.2, math.cos(math.radians(lat))))

        candidates: list[tuple[float, dict[str, Any]]] = []
        for sid, _sidx, scode, sname, sname_kn, _snorm, slat, slon in (
            self._stop_rows or []
        ):
            if abs(slat - lat) > deg_lat or abs(slon - lon) > deg_lon:
                continue
            d = haversine_m(lat, lon, slat, slon)
            if d <= radius_m:
                candidates.append(
                    (
                        d,
                        {
                            "stop_id": sid,
                            "stop_code": scode,
                            "stop_name": sname,
                            "stop_name_kn": sname_kn or None,
                            "lat": slat,
                            "lon": slon,
                            "distance_m": round(d),
                        },
                    )
                )
        candidates.sort(key=lambda x: x[0])
        top = [item[1] for item in candidates[:limit]]

        if top:
            with self.connect() as conn:
                for st in top:
                    r_rows = conn.execute(
                        """
                        SELECT DISTINCT r.route_id, r.route_short_name
                        FROM stop_routes sr
                        JOIN routes r ON r.route_id = sr.route_id
                        WHERE sr.stop_id = ?
                        ORDER BY LENGTH(r.route_short_name), r.route_short_name
                        LIMIT 12
                        """,
                        (st["stop_id"],),
                    ).fetchall()
                    st["routes"] = [
                        {
                            "route_id": r["route_id"],
                            "route_short_name": r["route_short_name"],
                        }
                        for r in r_rows
                    ]
        return top

    def get_stop_scheduled_arrivals(
        self,
        stop_id: str,
        now_dt: datetime | None = None,
        window_minutes: int = 90,
        limit: int = 30,
    ) -> dict[str, Any]:
        """Fetch routes serving stop + upcoming scheduled departures (incl. post-midnight carry-over)."""
        self._ensure_caches()
        stop = self.get_stop(stop_id)
        if stop is None:
            raise KeyError("Stop not found")

        now_ist = (now_dt or datetime.now(_IST)).astimezone(_IST)
        sec_today = now_ist.hour * 3600 + now_ist.minute * 60 + now_ist.second
        today_date = now_ist.date()
        yest_date = today_date - timedelta(days=1)

        today_svcs = self.get_active_service_ids(today_date)
        yest_svcs = self.get_active_service_ids(yest_date)
        window_s = window_minutes * 60

        with self.connect() as conn:
            routes_serving = conn.execute(
                """
                SELECT DISTINCT r.route_id, r.route_short_name, r.route_long_name, r.route_desc
                FROM stop_routes sr
                JOIN routes r ON r.route_id = sr.route_id
                WHERE sr.stop_id = ?
                ORDER BY LENGTH(r.route_short_name), r.route_short_name
                """,
                (stop_id,),
            ).fetchall()

            # Deduplicate routes serving stop by route_short_name
            seen_short: set[str] = set()
            routes_out: list[dict[str, Any]] = []
            for r in routes_serving:
                sn = r["route_short_name"]
                if sn in seen_short:
                    continue
                seen_short.add(sn)
                routes_out.append(
                    {
                        "route_id": r["route_id"],
                        "route_short_name": sn,
                        "route_long_name": r["route_long_name"] or "",
                        "route_desc": r["route_desc"] or "",
                    }
                )

            arrivals: list[dict[str, Any]] = []

            def collect_window(min_sec: int, max_sec: int, svcs: set[str], offset_base: int) -> None:
                rows = conn.execute(
                    """
                    SELECT st.dep_sec, st.departure_time, t.trip_id, t.service_id,
                           t.direction_id, t.trip_headsign,
                           r.route_id, r.route_short_name, r.route_long_name, r.route_desc
                    FROM stop_times st
                    JOIN trips t ON t.trip_id = st.trip_id
                    JOIN routes r ON r.route_id = t.route_id
                    WHERE st.stop_id = ? AND st.dep_sec BETWEEN ? AND ?
                    ORDER BY st.dep_sec ASC
                    LIMIT 120
                    """,
                    (stop_id, min_sec, max_sec),
                ).fetchall()
                for row in rows:
                    if svcs and row["service_id"] not in svcs:
                        continue
                    eta_s = int(row["dep_sec"]) - offset_base
                    if eta_s < 0 or eta_s > window_s:
                        continue
                    arrivals.append(
                        {
                            "route_id": row["route_id"],
                            "route_no": row["route_short_name"],
                            "route_long_name": row["route_long_name"] or "",
                            "direction_id": int(row["direction_id"] or 0),
                            "headsign": row["trip_headsign"] or "",
                            "trip_id": row["trip_id"],
                            "scheduled_time": format_sec_hhmm(int(row["dep_sec"])),
                            "eta_seconds": eta_s,
                            "eta_label": "SCHEDULED",
                            "vehicle_no": None,
                            "bus_type": service_category_for_route(
                                row["route_short_name"], row["route_desc"] or ""
                            ),
                        }
                    )

            collect_window(sec_today, sec_today + window_s, today_svcs, sec_today)
            # Between 00:00 and 04:00, also check yesterday's >24:00:00 trips
            if sec_today < 4 * 3600:
                yest_sec = sec_today + 86400
                collect_window(yest_sec, yest_sec + window_s, yest_svcs, yest_sec)

            arrivals.sort(key=lambda a: a["eta_seconds"])

        return {
            "stop": stop,
            "routes": routes_out,
            "scheduled_arrivals": arrivals[:limit],
        }

    def get_timetable(
        self,
        route_id: str,
        direction_id: int = 0,
        stop_id: str | None = None,
        target_date: date | None = None,
    ) -> dict[str, Any]:
        self._ensure_caches()
        rmeta = self.get_route_meta(route_id)
        if rmeta is None:
            raise KeyError("Route not found")
        canonical_id = rmeta["route_id"]
        d_date = target_date or datetime.now(_IST).date()
        active_svcs = self.get_active_service_ids(d_date)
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
        if chosen_stop_id:
            with self.connect() as conn:
                rows = conn.execute(
                    """
                    SELECT st.dep_sec, st.departure_time, t.trip_id, t.service_id, t.trip_headsign
                    FROM stop_times st
                    JOIN trips t ON t.trip_id = st.trip_id
                    WHERE st.stop_id = ? AND t.route_id = ? AND t.direction_id = ?
                    ORDER BY st.dep_sec ASC
                    """,
                    (chosen_stop_id, canonical_id, direction_id),
                ).fetchall()
                for r in rows:
                    if active_svcs and r["service_id"] not in active_svcs:
                        continue
                    sec = int(r["dep_sec"])
                    departures.append(
                        {
                            "trip_id": r["trip_id"],
                            "headsign": r["trip_headsign"] or "",
                            "dep_sec": sec,
                            "time": format_sec_hhmm(sec),
                            "next_day": sec >= 86400,
                        }
                    )

        return {
            "route": rmeta,
            "direction_id": direction_id,
            "date": d_date.isoformat(),
            "day_type": day_type,
            "stop": chosen_stop,
            "stops": ordered_stops,
            "departures": departures,
        }

    def get_database_stats(self) -> dict[str, Any]:
        self._ensure_caches()
        with self.connect() as conn:
            stops_n = int(conn.execute("SELECT COUNT(*) FROM stops").fetchone()[0])
            stops_kn_n = int(
                conn.execute(
                    "SELECT COUNT(*) FROM stops WHERE stop_name_kn IS NOT NULL AND stop_name_kn != ''"
                ).fetchone()[0]
            )
            routes_n = int(conn.execute("SELECT COUNT(*) FROM routes").fetchone()[0])
            unique_route_nums = int(
                conn.execute("SELECT COUNT(DISTINCT route_short_name) FROM routes").fetchone()[0]
            )
            routes_kn_n = int(
                conn.execute(
                    "SELECT COUNT(*) FROM routes WHERE route_long_name_kn IS NOT NULL AND route_long_name_kn != ''"
                ).fetchone()[0]
            )
            trips_n = int(conn.execute("SELECT COUNT(*) FROM trips").fetchone()[0])
            shapes_n = int(conn.execute("SELECT COUNT(*) FROM shapes").fetchone()[0])
            stop_times_n = int(conn.execute("SELECT COUNT(*) FROM stop_times").fetchone()[0])
            fare_rules_n = int(conn.execute("SELECT COUNT(*) FROM fare_rules").fetchone()[0])
            fare_attrs_n = int(conn.execute("SELECT COUNT(*) FROM fare_attributes").fetchone()[0])

        return {
            "stops": stops_n,
            "routes": routes_n,
            "unique_route_numbers": unique_route_nums,
            "trips": trips_n,
            "shapes": shapes_n,
            "stop_times": stop_times_n,
            "fare_attributes": fare_attrs_n,
            "fare_rules": fare_rules_n,
            "kannada_stops_count": stops_kn_n,
            "kannada_stops_pct": round((stops_kn_n / stops_n) * 100, 1) if stops_n else 0.0,
            "kannada_routes_count": routes_kn_n,
            "kannada_routes_pct": round((routes_kn_n / routes_n) * 100, 1) if routes_n else 0.0,
            "kannada_routes_derived_count": self._routes_kn_derived_count,
            "kannada_routes_derived_pct": round((self._routes_kn_derived_count / routes_n) * 100, 1)
            if routes_n
            else 0.0,
        }

    def get_version_info(self) -> dict[str, Any]:
        """Return compact DB hash + GTFS calendar span for /api/version mismatch checks."""
        if not self.db_path.exists():
            return {
                "db_available": False,
                "db_build_hash": None,
                "gtfs_date": None,
            }
        st = self.db_path.stat()
        db_hash = f"{st.st_size:x}-{int(st.st_mtime):x}"
        gtfs_date: str | None = None
        try:
            with self.connect() as conn:
                row = conn.execute(
                    "SELECT MIN(start_date) AS s0, MAX(end_date) AS e0 FROM calendar"
                ).fetchone()
                if row and row["s0"] and row["e0"]:
                    gtfs_date = f"{row['s0']}..{row['e0']}"
        except Exception:
            gtfs_date = None
        return {
            "db_available": True,
            "db_build_hash": db_hash,
            "gtfs_date": gtfs_date,
        }
