"""GTFS -> SQLite (bmtc.db) preparation script (Phase 2).

Idempotent and re-runnable: builds into a temporary database file, verifies row
counts, and atomically replaces the target database on success.

Usage:
    python -m backend.prep [--gtfs-dir gtfs] [--db-path data/bmtc.db]
"""

from __future__ import annotations

import argparse
from array import array
import csv
import json
import math
import os
import sqlite3
import time
from pathlib import Path
from typing import Iterable

from backend.config import load_settings

# Bengaluru ~12.97 N projection constants for fast meter-scale Douglas-Peucker
_M_PER_DEG_LAT = 110574.0
_M_PER_DEG_LON = 111320.0 * math.cos(math.radians(12.97))
_CHUNK_SIZE = 50_000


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
        h = int(parts[0])
        m = int(parts[1])
        s = int(parts[2])
    except ValueError:
        return None
    if h < 0 or m < 0 or m >= 60 or s < 0 or s >= 60:
        return None
    return h * 3600 + m * 60 + s


def _to_int(val: str | None, default: int = 0) -> int:
    if val is None or val == "":
        return default
    return int(float(val))


def _to_float(val: str | None, default: float | None = None) -> float | None:
    if val is None or val == "":
        return default
    return float(val)


def _point_to_segment_dist_m(
    px: float, py: float, ax: float, ay: float, bx: float, by: float
) -> float:
    """Perpendicular distance in meters from (px, py) to segment (ax, ay)-(bx, by)."""
    dx = (bx - ax) * _M_PER_DEG_LON
    dy = (by - ay) * _M_PER_DEG_LAT
    dpx = (px - ax) * _M_PER_DEG_LON
    dpy = (py - ay) * _M_PER_DEG_LAT
    seg_len_sq = dx * dx + dy * dy
    if seg_len_sq == 0.0:
        return math.hypot(dpx, dpy)
    t = max(0.0, min(1.0, (dpx * dx + dpy * dy) / seg_len_sq))
    return math.hypot(dpx - t * dx, dpy - t * dy)


def simplify_polyline_m(
    coords: list[tuple[float, float]], tolerance_m: float = 10.0
) -> list[list[float]]:
    """Iterative Douglas-Peucker simplification returning [[lon, lat], ...]."""
    n = len(coords)
    if n <= 2:
        return [[round(lon, 5), round(lat, 5)] for lon, lat in coords]

    keep = bytearray(n)
    keep[0] = 1
    keep[n - 1] = 1
    stack: list[tuple[int, int]] = [(0, n - 1)]

    while stack:
        start, end = stack.pop()
        if end - start <= 1:
            continue
        ax, ay = coords[start]
        bx, by = coords[end]
        max_dist = -1.0
        max_idx = -1
        for i in range(start + 1, end):
            px, py = coords[i]
            dist = _point_to_segment_dist_m(px, py, ax, ay, bx, by)
            if dist > max_dist:
                max_dist = dist
                max_idx = i
        if max_dist > tolerance_m and max_idx != -1:
            keep[max_idx] = 1
            stack.append((start, max_idx))
            stack.append((max_idx, end))

    return [
        [round(coords[i][0], 5), round(coords[i][1], 5)]
        for i in range(n)
        if keep[i]
    ]


def _verify_header(reader: csv.DictReader, required: Iterable[str], name: str) -> None:
    if reader.fieldnames is None:
        raise ValueError(f"Empty GTFS file (missing header): {name}")
    missing = [col for col in required if col not in reader.fieldnames]
    if missing:
        raise ValueError(f"{name} missing required columns: {missing}")


def _create_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        PRAGMA journal_mode = OFF;
        PRAGMA synchronous = OFF;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -64000;

        CREATE TABLE agency (
            agency_id TEXT PRIMARY KEY,
            agency_name TEXT NOT NULL,
            agency_url TEXT,
            agency_timezone TEXT,
            agency_lang TEXT
        );

        CREATE TABLE calendar (
            service_id TEXT PRIMARY KEY,
            monday INTEGER NOT NULL,
            tuesday INTEGER NOT NULL,
            wednesday INTEGER NOT NULL,
            thursday INTEGER NOT NULL,
            friday INTEGER NOT NULL,
            saturday INTEGER NOT NULL,
            sunday INTEGER NOT NULL,
            start_date TEXT NOT NULL,
            end_date TEXT NOT NULL
        );

        CREATE TABLE stops (
            stop_id TEXT PRIMARY KEY,
            stop_idx INTEGER UNIQUE NOT NULL,
            stop_code TEXT,
            stop_name TEXT NOT NULL,
            stop_name_kn TEXT,
            stop_desc TEXT,
            stop_lat REAL NOT NULL,
            stop_lon REAL NOT NULL,
            zone_id TEXT,
            location_type INTEGER DEFAULT 0,
            parent_station TEXT
        );

        CREATE TABLE routes (
            route_id TEXT PRIMARY KEY,
            route_idx INTEGER UNIQUE NOT NULL,
            agency_id TEXT,
            route_short_name TEXT NOT NULL,
            route_long_name TEXT,
            route_long_name_kn TEXT,
            route_desc TEXT,
            route_type INTEGER DEFAULT 3
        );

        CREATE TABLE trips (
            trip_id TEXT PRIMARY KEY,
            route_id TEXT NOT NULL,
            service_id TEXT,
            trip_headsign TEXT,
            trip_short_name TEXT,
            direction_id INTEGER DEFAULT 0,
            shape_id TEXT
        );

        CREATE TABLE stop_times (
            trip_id TEXT NOT NULL,
            arrival_time TEXT,
            departure_time TEXT,
            arr_sec INTEGER,
            dep_sec INTEGER,
            stop_id TEXT NOT NULL,
            stop_sequence INTEGER NOT NULL,
            shape_dist_traveled REAL
        );

        CREATE TABLE shapes (
            shape_id TEXT PRIMARY KEY,
            coords_json TEXT NOT NULL,
            point_count INTEGER NOT NULL,
            orig_point_count INTEGER NOT NULL
        );

        CREATE TABLE translations (
            table_name TEXT NOT NULL,
            field_name TEXT NOT NULL,
            record_id TEXT NOT NULL,
            language TEXT NOT NULL,
            translation TEXT NOT NULL,
            PRIMARY KEY (table_name, field_name, record_id, language)
        ) WITHOUT ROWID;

        CREATE TABLE fare_attributes (
            fare_id TEXT PRIMARY KEY,
            price REAL NOT NULL,
            currency_type TEXT,
            payment_method INTEGER,
            transfers INTEGER,
            transfer_duration INTEGER,
            agency_id TEXT
        );

        CREATE TABLE fare_rules (
            route_idx INTEGER NOT NULL,
            origin_idx INTEGER NOT NULL,
            dest_idx INTEGER NOT NULL,
            price REAL NOT NULL,
            PRIMARY KEY (route_idx, origin_idx, dest_idx)
        ) WITHOUT ROWID;

        CREATE TABLE route_variants (
            route_id TEXT NOT NULL,
            direction_id INTEGER NOT NULL,
            shape_id TEXT NOT NULL,
            sample_trip_id TEXT NOT NULL,
            trip_headsign TEXT,
            trip_count INTEGER NOT NULL,
            PRIMARY KEY (route_id, direction_id, shape_id)
        );

        CREATE TABLE stop_routes (
            stop_id TEXT NOT NULL,
            route_id TEXT NOT NULL,
            direction_id INTEGER NOT NULL,
            PRIMARY KEY (stop_id, route_id, direction_id)
        ) WITHOUT ROWID;

        CREATE TABLE route_stops (
            route_id TEXT NOT NULL,
            direction_id INTEGER NOT NULL,
            stop_sequence INTEGER NOT NULL,
            stop_id TEXT NOT NULL,
            shape_dist_traveled REAL,
            PRIMARY KEY (route_id, direction_id, stop_sequence)
        ) WITHOUT ROWID;

        CREATE TABLE planner_patterns (
            pattern_id INTEGER PRIMARY KEY,
            route_id TEXT NOT NULL,
            direction_id INTEGER NOT NULL,
            stop_idxs_blob BLOB NOT NULL
        );

        CREATE TABLE planner_trips (
            trip_id TEXT PRIMARY KEY,
            pattern_id INTEGER NOT NULL,
            service_id TEXT NOT NULL,
            start_sec INTEGER NOT NULL,
            arr_secs_blob BLOB NOT NULL,
            dep_secs_blob BLOB NOT NULL
        );

        CREATE VIRTUAL TABLE stops_fts USING fts5(
            stop_id UNINDEXED,
            stop_name,
            stop_name_kn,
            stop_code,
            prefix='1 2 3',
            tokenize='unicode61'
        );

        CREATE VIRTUAL TABLE routes_fts USING fts5(
            route_id UNINDEXED,
            route_short_name,
            route_long_name,
            route_long_name_kn,
            route_desc,
            prefix='1 2 3',
            tokenize='unicode61'
        );
        """
    )


def _load_agency(conn: sqlite3.Connection, gtfs_dir: Path) -> int:
    path = gtfs_dir / "agency.txt"
    if not path.exists():
        return 0
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        rows = [
            (
                r.get("agency_id", "") or "BMTC",
                r.get("agency_name", ""),
                r.get("agency_url", ""),
                r.get("agency_timezone", ""),
                r.get("agency_lang", ""),
            )
            for r in reader
        ]
    conn.executemany("INSERT OR REPLACE INTO agency VALUES (?, ?, ?, ?, ?)", rows)
    return len(rows)


def _load_calendar(conn: sqlite3.Connection, gtfs_dir: Path) -> int:
    path = gtfs_dir / "calendar.txt"
    if not path.exists():
        return 0
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        _verify_header(
            reader,
            ("service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "start_date", "end_date"),
            "calendar.txt",
        )
        rows = [
            (
                r["service_id"].strip(),
                _to_int(r.get("monday")),
                _to_int(r.get("tuesday")),
                _to_int(r.get("wednesday")),
                _to_int(r.get("thursday")),
                _to_int(r.get("friday")),
                _to_int(r.get("saturday")),
                _to_int(r.get("sunday")),
                r.get("start_date", "").strip(),
                r.get("end_date", "").strip(),
            )
            for r in reader
        ]
    conn.executemany(
        "INSERT OR REPLACE INTO calendar VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        rows,
    )
    return len(rows)


def _load_translations(
    conn: sqlite3.Connection, gtfs_dir: Path
) -> tuple[int, dict[str, str], dict[str, str]]:
    path = gtfs_dir / "translations.txt"
    stop_kn: dict[str, str] = {}
    route_kn: dict[str, str] = {}
    if not path.exists():
        return 0, stop_kn, route_kn

    batch: list[tuple[str, str, str, str, str]] = []
    total = 0
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        _verify_header(
            reader,
            ("table_name", "field_name", "record_id", "language", "translation"),
            "translations.txt",
        )
        for r in reader:
            tbl = (r["table_name"] or "").strip()
            fld = (r["field_name"] or "").strip()
            rid = (r["record_id"] or "").strip()
            lang = (r["language"] or "").strip().lower()
            text = (r["translation"] or "").strip()
            if not (tbl and fld and rid and lang and text):
                continue
            if lang == "kn":
                if tbl == "stops" and fld == "stop_name":
                    stop_kn[rid] = text
                elif tbl == "routes" and fld in ("route_long_name", "route_short_name"):
                    route_kn[rid] = text
            batch.append((tbl, fld, rid, lang, text))
            if len(batch) >= _CHUNK_SIZE:
                conn.executemany(
                    "INSERT OR REPLACE INTO translations VALUES (?, ?, ?, ?, ?)", batch
                )
                total += len(batch)
                batch.clear()
    if batch:
        conn.executemany(
            "INSERT OR REPLACE INTO translations VALUES (?, ?, ?, ?, ?)", batch
        )
        total += len(batch)
    return total, stop_kn, route_kn


def _load_stops(
    conn: sqlite3.Connection, gtfs_dir: Path, stop_kn: dict[str, str]
) -> tuple[int, dict[str, int], dict[str, int]]:
    path = gtfs_dir / "stops.txt"
    stop_idx_map: dict[str, int] = {}
    zone_idx_map: dict[str, int] = {}
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        _verify_header(reader, ("stop_id", "stop_name", "stop_lat", "stop_lon"), "stops.txt")
        rows = []
        fts_rows = []
        for idx, r in enumerate(reader):
            sid = r["stop_id"].strip()
            sname = r["stop_name"].strip()
            sname_kn = stop_kn.get(sid)
            scode = (r.get("stop_code") or "").strip()
            zone_id = (r.get("zone_id") or "").strip() or sid
            stop_idx_map[sid] = idx
            zone_idx_map[zone_id] = idx
            zone_idx_map.setdefault(sid, idx)
            rows.append(
                (
                    sid,
                    idx,
                    scode,
                    sname,
                    sname_kn,
                    (r.get("stop_desc") or "").strip(),
                    float(r["stop_lat"]),
                    float(r["stop_lon"]),
                    zone_id,
                    _to_int(r.get("location_type"), 0),
                    (r.get("parent_station") or "").strip(),
                )
            )
            fts_rows.append((sid, sname, sname_kn or "", scode))
    conn.executemany(
        "INSERT OR REPLACE INTO stops VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        rows,
    )
    conn.executemany(
        "INSERT INTO stops_fts (stop_id, stop_name, stop_name_kn, stop_code) VALUES (?, ?, ?, ?)",
        fts_rows,
    )
    return len(rows), stop_idx_map, zone_idx_map


def _load_routes(
    conn: sqlite3.Connection, gtfs_dir: Path, route_kn: dict[str, str]
) -> tuple[int, dict[str, int]]:
    path = gtfs_dir / "routes.txt"
    route_idx_map: dict[str, int] = {}
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        _verify_header(reader, ("route_id", "route_short_name"), "routes.txt")
        rows = []
        fts_rows = []
        for idx, r in enumerate(reader):
            rid = r["route_id"].strip()
            short_name = r["route_short_name"].strip()
            long_name = (r.get("route_long_name") or "").strip()
            long_name_kn = route_kn.get(rid)
            desc = (r.get("route_desc") or "").strip()
            route_idx_map[rid] = idx
            rows.append(
                (
                    rid,
                    idx,
                    (r.get("agency_id") or "").strip(),
                    short_name,
                    long_name,
                    long_name_kn,
                    desc,
                    _to_int(r.get("route_type"), 3),
                )
            )
            fts_rows.append((rid, short_name, long_name, long_name_kn or "", desc))
    conn.executemany(
        "INSERT OR REPLACE INTO routes VALUES (?, ?, ?, ?, ?, ?, ?, ?)", rows
    )
    conn.executemany(
        "INSERT INTO routes_fts (route_id, route_short_name, route_long_name, route_long_name_kn, route_desc) VALUES (?, ?, ?, ?, ?)",
        fts_rows,
    )
    return len(rows), route_idx_map


def _load_trips(
    conn: sqlite3.Connection, gtfs_dir: Path
) -> tuple[int, set[str], dict[str, tuple[str, str, int]]]:
    path = gtfs_dir / "trips.txt"
    used_shapes: set[str] = set()
    trip_meta: dict[str, tuple[str, str, int]] = {}
    batch: list[tuple] = []
    total = 0
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        _verify_header(reader, ("trip_id", "route_id", "shape_id"), "trips.txt")
        for r in reader:
            tid = r["trip_id"].strip()
            rid = r["route_id"].strip()
            sid = (r.get("service_id") or "").strip()
            d_id = _to_int(r.get("direction_id"), 0)
            shape_id = (r.get("shape_id") or "").strip()
            if shape_id:
                used_shapes.add(shape_id)
            trip_meta[tid] = (rid, sid, d_id)
            batch.append(
                (
                    tid,
                    rid,
                    sid,
                    (r.get("trip_headsign") or "").strip(),
                    (r.get("trip_short_name") or "").strip(),
                    d_id,
                    shape_id,
                )
            )
            if len(batch) >= _CHUNK_SIZE:
                conn.executemany(
                    "INSERT OR REPLACE INTO trips VALUES (?, ?, ?, ?, ?, ?, ?)",
                    batch,
                )
                total += len(batch)
                batch.clear()
        if batch:
            conn.executemany(
                "INSERT OR REPLACE INTO trips VALUES (?, ?, ?, ?, ?, ?, ?)",
                batch,
            )
            total += len(batch)
    return total, used_shapes, trip_meta


def _load_stop_times(conn: sqlite3.Connection, gtfs_dir: Path) -> int:
    path = gtfs_dir / "stop_times.txt"
    batch: list[tuple] = []
    total = 0
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        _verify_header(reader, ("trip_id", "stop_id", "stop_sequence"), "stop_times.txt")
        for r in reader:
            arr_s = (r.get("arrival_time") or "").strip()
            dep_s = (r.get("departure_time") or "").strip()
            arr_sec = parse_gtfs_time_sec(arr_s)
            dep_sec = parse_gtfs_time_sec(dep_s)
            if arr_sec is None:
                arr_sec = dep_sec
            if dep_sec is None:
                dep_sec = arr_sec
            batch.append(
                (
                    r["trip_id"].strip(),
                    arr_s,
                    dep_s,
                    arr_sec,
                    dep_sec,
                    r["stop_id"].strip(),
                    _to_int(r["stop_sequence"], 0),
                    _to_float(r.get("shape_dist_traveled")),
                )
            )
            if len(batch) >= _CHUNK_SIZE:
                conn.executemany(
                    "INSERT INTO stop_times VALUES (?, ?, ?, ?, ?, ?, ?, ?)", batch
                )
                total += len(batch)
                batch.clear()
        if batch:
            conn.executemany(
                "INSERT INTO stop_times VALUES (?, ?, ?, ?, ?, ?, ?, ?)", batch
            )
            total += len(batch)
    return total


def _load_shapes(
    conn: sqlite3.Connection,
    gtfs_dir: Path,
    used_shapes: set[str],
    tolerance_m: float = 10.0,
) -> tuple[int, int, int]:
    path = gtfs_dir / "shapes.txt"
    if not path.exists():
        return 0, 0, 0
    grouped: dict[str, list[tuple[int, float, float]]] = {}
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        _verify_header(
            reader,
            ("shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"),
            "shapes.txt",
        )
        for r in reader:
            sid = r["shape_id"].strip()
            if sid not in used_shapes:
                continue
            grouped.setdefault(sid, []).append(
                (
                    _to_int(r["shape_pt_sequence"], 0),
                    float(r["shape_pt_lon"]),
                    float(r["shape_pt_lat"]),
                )
            )

    batch: list[tuple[str, str, int, int]] = []
    orig_pts_total = 0
    kept_pts_total = 0
    for sid, pts in grouped.items():
        pts.sort(key=lambda item: item[0])
        orig_pts = len(pts)
        orig_pts_total += orig_pts
        simplified = simplify_polyline_m([(lon, lat) for _, lon, lat in pts], tolerance_m)
        kept_pts = len(simplified)
        kept_pts_total += kept_pts
        batch.append(
            (sid, json.dumps(simplified, separators=(",", ":")), kept_pts, orig_pts)
        )
        if len(batch) >= 2000:
            conn.executemany("INSERT INTO shapes VALUES (?, ?, ?, ?)", batch)
            batch.clear()
    if batch:
        conn.executemany("INSERT INTO shapes VALUES (?, ?, ?, ?)", batch)
    return len(grouped), orig_pts_total, kept_pts_total


def _load_fares(
    conn: sqlite3.Connection,
    gtfs_dir: Path,
    route_idx_map: dict[str, int],
    zone_idx_map: dict[str, int],
) -> tuple[int, int]:
    attr_path = gtfs_dir / "fare_attributes.txt"
    rules_path = gtfs_dir / "fare_rules.txt"
    if not attr_path.exists():
        return 0, 0

    price_by_fare_id: dict[str, float] = {}
    attr_rows = []
    with open(attr_path, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        _verify_header(reader, ("fare_id", "price"), "fare_attributes.txt")
        for r in reader:
            fid = r["fare_id"].strip()
            price = float(r["price"])
            price_by_fare_id[fid] = price
            attr_rows.append(
                (
                    fid,
                    price,
                    (r.get("currency_type") or "INR").strip(),
                    _to_int(r.get("payment_method"), 0),
                    _to_int(r.get("transfers"), 0),
                    _to_int(r.get("transfer_duration"), 0),
                    (r.get("agency_id") or "").strip(),
                )
            )
    conn.executemany(
        "INSERT OR REPLACE INTO fare_attributes VALUES (?, ?, ?, ?, ?, ?, ?)",
        attr_rows,
    )

    if not rules_path.exists():
        return len(attr_rows), 0

    rules_cnt = 0
    batch: list[tuple[int, int, int, float]] = []
    with open(rules_path, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        _verify_header(
            reader,
            ("fare_id", "route_id", "origin_id", "destination_id"),
            "fare_rules.txt",
        )
        for r in reader:
            fid = r["fare_id"].strip()
            rid = r["route_id"].strip()
            oid = r["origin_id"].strip()
            did = r["destination_id"].strip()
            r_idx = route_idx_map.get(rid)
            o_idx = zone_idx_map.get(oid)
            d_idx = zone_idx_map.get(did)
            price = price_by_fare_id.get(fid)
            if r_idx is None or o_idx is None or d_idx is None or price is None:
                continue
            batch.append((r_idx, o_idx, d_idx, price))
            if len(batch) >= _CHUNK_SIZE:
                conn.executemany(
                    "INSERT OR REPLACE INTO fare_rules VALUES (?, ?, ?, ?)", batch
                )
                rules_cnt += len(batch)
                batch.clear()
        if batch:
            conn.executemany(
                "INSERT OR REPLACE INTO fare_rules VALUES (?, ?, ?, ?)", batch
            )
            rules_cnt += len(batch)

    return len(attr_rows), rules_cnt


def _build_indexes_and_derived(
    conn: sqlite3.Connection,
    stop_idx_map: dict[str, int],
    trip_meta: dict[str, tuple[str, str, int]],
) -> tuple[int, int, int]:
    conn.executescript(
        """
        CREATE INDEX idx_stops_lat_lon ON stops (stop_lat, stop_lon);
        CREATE INDEX idx_stops_name ON stops (stop_name);
        CREATE INDEX idx_stops_idx ON stops (stop_idx);
        CREATE INDEX idx_routes_short_name ON routes (route_short_name);
        CREATE INDEX idx_routes_idx ON routes (route_idx);
        CREATE INDEX idx_trips_route ON trips (route_id, direction_id);
        CREATE INDEX idx_trips_shape ON trips (shape_id);
        CREATE INDEX idx_stop_times_trip_seq ON stop_times (trip_id, stop_sequence);
        CREATE INDEX idx_stop_times_stop_dep_sec ON stop_times (stop_id, dep_sec);

        INSERT INTO route_variants (
            route_id, direction_id, shape_id, sample_trip_id, trip_headsign, trip_count
        )
        SELECT
            route_id,
            COALESCE(direction_id, 0),
            COALESCE(shape_id, ''),
            MIN(trip_id),
            MAX(trip_headsign),
            COUNT(*)
        FROM trips
        GROUP BY route_id, COALESCE(direction_id, 0), COALESCE(shape_id, '');

        INSERT OR IGNORE INTO route_stops (
            route_id, direction_id, stop_sequence, stop_id, shape_dist_traveled
        )
        SELECT
            rv.route_id,
            rv.direction_id,
            st.stop_sequence,
            st.stop_id,
            st.shape_dist_traveled
        FROM (
            SELECT route_id, direction_id, sample_trip_id
            FROM route_variants
            GROUP BY route_id, direction_id
            HAVING trip_count = MAX(trip_count)
        ) rv
        JOIN stop_times st ON st.trip_id = rv.sample_trip_id;
        """
    )

    # Build planner_patterns, planner_trips, and stop_routes by streaming stop_times ordered by trip_id, stop_sequence
    pattern_map: dict[tuple[str, int, bytes], int] = {}
    pattern_rows: list[tuple[int, str, int, bytes]] = []
    trip_rows: list[tuple[str, int, str, int, bytes, bytes]] = []
    stop_route_pairs: set[tuple[str, str, int]] = set()

    cur = conn.execute(
        "SELECT trip_id, stop_id, arr_sec, dep_sec FROM stop_times ORDER BY trip_id, stop_sequence"
    )
    current_tid: str | None = None
    cur_stop_idxs = array("i")
    cur_arr_secs = array("i")
    cur_dep_secs = array("i")

    def flush_trip(tid: str) -> None:
        if not cur_stop_idxs:
            return
        meta = trip_meta.get(tid)
        if meta is None:
            return
        rid, sid, d_id = meta
        stop_blob = cur_stop_idxs.tobytes()
        pkey = (rid, d_id, stop_blob)
        pid = pattern_map.get(pkey)
        if pid is None:
            pid = len(pattern_rows) + 1
            pattern_map[pkey] = pid
            pattern_rows.append((pid, rid, d_id, stop_blob))
        start_sec = cur_dep_secs[0]
        trip_rows.append(
            (tid, pid, sid, start_sec, cur_arr_secs.tobytes(), cur_dep_secs.tobytes())
        )

    for tid, stop_id, arr_sec, dep_sec in cur:
        s_idx = stop_idx_map.get(stop_id)
        if s_idx is None:
            continue
        meta = trip_meta.get(tid)
        if meta is not None:
            stop_route_pairs.add((stop_id, meta[0], meta[2]))
        if current_tid is not None and tid != current_tid:
            flush_trip(current_tid)
            cur_stop_idxs = array("i")
            cur_arr_secs = array("i")
            cur_dep_secs = array("i")
        current_tid = tid
        a = int(arr_sec) if arr_sec is not None else 0
        d = int(dep_sec) if dep_sec is not None else a
        cur_stop_idxs.append(s_idx)
        cur_arr_secs.append(a)
        cur_dep_secs.append(d)

    if current_tid is not None:
        flush_trip(current_tid)

    conn.executemany(
        "INSERT INTO stop_routes VALUES (?, ?, ?)", list(stop_route_pairs)
    )
    conn.executemany(
        "INSERT INTO planner_patterns VALUES (?, ?, ?, ?)", pattern_rows
    )
    for i in range(0, len(trip_rows), _CHUNK_SIZE):
        conn.executemany(
            "INSERT INTO planner_trips VALUES (?, ?, ?, ?, ?, ?)",
            trip_rows[i : i + _CHUNK_SIZE],
        )

    conn.executescript(
        """
        CREATE INDEX idx_stop_routes_route ON stop_routes (route_id, direction_id);
        CREATE INDEX idx_planner_trips_pattern ON planner_trips (pattern_id, start_sec);
        ANALYZE;
        """
    )

    variants_cnt = int(conn.execute("SELECT COUNT(*) FROM route_variants").fetchone()[0])
    return variants_cnt, len(pattern_rows), len(trip_rows)


def build_database(gtfs_dir: Path, db_path: Path, tolerance_m: float = 10.0) -> dict[str, int]:
    """Build SQLite database from GTFS directory, verify counts, and swap atomically."""
    t0 = time.perf_counter()
    db_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = db_path.with_suffix(".db.tmp")
    if tmp_path.exists():
        tmp_path.unlink()

    conn = sqlite3.connect(tmp_path)
    try:
        _create_schema(conn)
        agency_cnt = _load_agency(conn, gtfs_dir)
        cal_cnt = _load_calendar(conn, gtfs_dir)
        trans_cnt, stop_kn, route_kn = _load_translations(conn, gtfs_dir)
        stops_cnt, stop_idx_map, zone_idx_map = _load_stops(conn, gtfs_dir, stop_kn)
        routes_cnt, route_idx_map = _load_routes(conn, gtfs_dir, route_kn)
        trips_cnt, used_shapes, trip_meta = _load_trips(conn, gtfs_dir)
        stop_times_cnt = _load_stop_times(conn, gtfs_dir)
        shapes_cnt, orig_shape_pts, kept_shape_pts = _load_shapes(
            conn, gtfs_dir, used_shapes, tolerance_m=tolerance_m
        )
        fare_attr_cnt, fare_rules_cnt = _load_fares(
            conn, gtfs_dir, route_idx_map, zone_idx_map
        )
        variants_cnt, patterns_cnt, planner_trips_cnt = _build_indexes_and_derived(
            conn, stop_idx_map, trip_meta
        )
        conn.commit()

        # Verify critical counts before swapping
        if stops_cnt <= 0 or routes_cnt <= 0 or trips_cnt <= 0 or stop_times_cnt <= 0:
            raise RuntimeError("Critical GTFS tables are empty; aborting DB swap")
        if (gtfs_dir / "fare_rules.txt").exists() and fare_rules_cnt <= 0:
            raise RuntimeError("fare_rules.txt present but 0 fare rules loaded; aborting")
        if (gtfs_dir / "translations.txt").exists() and trans_cnt <= 0:
            raise RuntimeError("translations.txt present but 0 translations loaded; aborting")
    except Exception:
        conn.close()
        if tmp_path.exists():
            tmp_path.unlink()
        raise
    conn.close()

    wal_conn = sqlite3.connect(tmp_path)
    wal_conn.execute("PRAGMA journal_mode = WAL;")
    wal_conn.close()

    os.replace(tmp_path, db_path)
    elapsed = time.perf_counter() - t0
    size_mb = db_path.stat().st_size / (1024 * 1024)

    counts = {
        "agency": agency_cnt,
        "calendar": cal_cnt,
        "translations": trans_cnt,
        "stops": stops_cnt,
        "stops_kn": len(stop_kn),
        "routes": routes_cnt,
        "routes_kn": len(route_kn),
        "trips": trips_cnt,
        "stop_times": stop_times_cnt,
        "shapes": shapes_cnt,
        "fare_attributes": fare_attr_cnt,
        "fare_rules": fare_rules_cnt,
        "route_variants": variants_cnt,
        "planner_patterns": patterns_cnt,
        "planner_trips": planner_trips_cnt,
        "shape_pts_original": orig_shape_pts,
        "shape_pts_simplified": kept_shape_pts,
    }
    print(f"Built {db_path} ({size_mb:.2f} MB) in {elapsed:.2f}s")
    for k, v in counts.items():
        print(f"  {k}: {v:,}")
    return counts


def export_routes_lookup(
    db_path: Path, out_gz_path: Path, out_plain_path: Path | None = None
) -> int:
    """Export compact route_id -> [route_short_name, route_long_name] lookup for serverless fallback."""
    import gzip
    import json

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        rows = conn.execute(
            "SELECT route_id, route_short_name, route_long_name FROM routes"
        ).fetchall()
    finally:
        conn.close()
    mapping = {r[0]: [r[1] or "", r[2] or ""] for r in rows}
    raw = json.dumps(mapping, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    out_gz_path.parent.mkdir(parents=True, exist_ok=True)
    out_gz_path.write_bytes(gzip.compress(raw, compresslevel=9))
    if out_plain_path is not None:
        out_plain_path.parent.mkdir(parents=True, exist_ok=True)
        out_plain_path.write_bytes(raw)
    return len(mapping)


def main() -> None:
    settings = load_settings()
    parser = argparse.ArgumentParser(description="Build BMTC SQLite database from GTFS")
    parser.add_argument("--gtfs-dir", type=Path, default=settings.gtfs_dir)
    parser.add_argument("--db-path", type=Path, default=settings.db_path)
    parser.add_argument("--tolerance-m", type=float, default=10.0)
    args = parser.parse_args()
    counts = build_database(args.gtfs_dir, args.db_path, tolerance_m=args.tolerance_m)
    if counts.get("routes", 0) >= 50:
        exported = export_routes_lookup(
            args.db_path,
            settings.routes_lookup_path,
            out_plain_path=settings.frontend_dist_dir.parent / "public" / "assets" / "routes-lookup.json",
        )
        print(f"  routes_lookup_exported: {exported:,}")


if __name__ == "__main__":
    main()
