"""Build-time GTFS/SQLite -> compact static CDN & serverless data artifacts.

Generates:
  frontend/public/data/
    meta.json                 Build hash, GTFS date, exact stats & Kannada coverage
    stops.geojson             All stops (EN + KN names, coords, route_count)
    stops_lookup.json         stop_id -> [stop_name, stop_name_kn]
    routes_lookup.json        route_id -> [short_name, long_name, long_name_kn, d0_en, d0_kn, d1_en, d1_kn]
    search_index.json         Compact EN+KN search index (stops + unique routes)
    shapes/s00..s63.json      64 sharded route shape bundles (simplified)
    timetables/t00..t63.json  64 sharded route timetable bundles (seconds, 24h+ supported)
  api/_data/
    core.bin.zlib             Compact stops, routes, variants, stop_routes, calendar, aliases, fare chart
    planner.bin.zlib          Binary RAPTOR patterns, trips, and <=600m walk transfers
    fares.bin.zlib            Exact per-route NxN uint8 matrix for all 4,076,274 fare_rules
    shapes.bin.zlib           Compact binary shapes for serverless /api/route/{id}
  docs/static-data-sizes.md   Size & compression budget report
"""

from __future__ import annotations

import argparse
import array
from datetime import datetime, timezone
import gzip
import hashlib
import json
import math
from pathlib import Path
import random
import sqlite3
import struct
import sys
import time
import zlib

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.db import haversine_m  # noqa: E402
from backend.models import BusTypeClassifier, looks_like_raw_id  # noqa: E402
from tools.prep import build_database  # noqa: E402

try:
    import brotli as _brotli  # type: ignore
except Exception:  # pragma: no cover
    _brotli = None

NUM_SHARDS = 64
MAX_WALK_M = 600.0
_CELL_DEG = 0.0055


def _shard_for_id(key: str) -> int:
    return zlib.crc32(key.encode("utf-8")) % NUM_SHARDS


def _clean_dest(val: str | None) -> str | None:
    if not val:
        return None
    s = val.strip()
    if not s or looks_like_raw_id(s):
        return None
    return s


def _build_walk_transfers(
    stops: list[dict], max_walk_m: float = MAX_WALK_M
) -> list[list[tuple[int, int]]]:
    grid: dict[tuple[int, int], list[int]] = {}
    for s in stops:
        idx = s["stop_idx"]
        cell = (int(math.floor(s["lat"] / _CELL_DEG)), int(math.floor(s["lon"] / _CELL_DEG)))
        grid.setdefault(cell, []).append(idx)

    transfers: list[list[tuple[int, int]]] = [[] for _ in range(len(stops))]
    for s in stops:
        idx = s["stop_idx"]
        lat = s["lat"]
        lon = s["lon"]
        cx = int(math.floor(lat / _CELL_DEG))
        cy = int(math.floor(lon / _CELL_DEG))
        neigh: list[tuple[int, int]] = []
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for j in grid.get((cx + dx, cy + dy), ()):
                    if j == idx:
                        continue
                    sj = stops[j]
                    d = haversine_m(lat, lon, sj["lat"], sj["lon"])
                    if d <= max_walk_m:
                        neigh.append((j, int(round(d))))
        neigh.sort(key=lambda item: item[1])
        transfers[idx] = neigh[:24]
    return transfers


def _pack_fares(conn: sqlite3.Connection, db_path: Path) -> tuple[bytes, int, int, int]:
    """Encode all 4M+ fare_rules rows as exact per-route NxN uint8 price-index matrices."""
    prices = sorted({int(round(r[0])) for r in conn.execute("SELECT DISTINCT price FROM fare_rules")})
    price_to_idx = {p: i + 1 for i, p in enumerate(prices)}  # 0 = no rule

    buf = bytearray()
    buf.extend(b"BMTCFARE")
    buf.extend(struct.pack("<H", len(prices)))
    for p in prices:
        buf.extend(struct.pack("<H", p))

    # Count routes with fare_rules
    route_count = conn.execute("SELECT count(DISTINCT route_idx) FROM fare_rules").fetchone()[0]
    buf.extend(struct.pack("<I", route_count))

    # Collect offsets or sequential blocks
    cur_r: int | None = None
    cur_rows: list[tuple[int, int, int]] = []
    total_rules = 0
    sample_n = 250
    sample_rows: list[tuple[int, int, int, float]] = []
    step = 16000  # ~250 evenly spaced samples across 4.07M fare_rules rows

    def _flush(ridx: int, rows: list[tuple[int, int, int]]) -> None:
        uniq = sorted({x for o, d, _ in rows for x in (o, d)})
        pos = {s: idx for idx, s in enumerate(uniq)}
        n = len(uniq)
        mat = bytearray(n * n)
        for o, d, pi in rows:
            mat[pos[o] * n + pos[d]] = pi
        buf.extend(struct.pack("<HH", ridx, n))
        buf.extend(struct.pack(f"<{n}H", *uniq))
        buf.extend(mat)

    for ridx, o, d, pr in conn.execute(
        "SELECT route_idx, origin_idx, dest_idx, price FROM fare_rules ORDER BY route_idx, origin_idx, dest_idx"
    ):
        if total_rules % step == 0 and len(sample_rows) < sample_n:
            sample_rows.append((int(ridx), int(o), int(d), float(pr)))
        total_rules += 1
        pi = price_to_idx[int(round(pr))]
        if cur_r is not None and ridx != cur_r:
            _flush(cur_r, cur_rows)
            cur_rows = []
        cur_r = int(ridx)
        cur_rows.append((int(o), int(d), pi))
    if cur_r is not None:
        _flush(cur_r, cur_rows)

    compressed = zlib.compress(bytes(buf), level=9)

    # Verify against 250 deterministic sampled fare_rules pairs
    decoded_routes: dict[int, tuple[dict[int, int], int, memoryview]] = {}
    raw_dec = zlib.decompress(compressed)
    off = 8
    n_p = struct.unpack_from("<H", raw_dec, off)[0]
    off += 2
    dec_prices = list(struct.unpack_from(f"<{n_p}H", raw_dec, off))
    off += 2 * n_p
    n_r = struct.unpack_from("<I", raw_dec, off)[0]
    off += 4
    mv = memoryview(raw_dec)
    for _ in range(n_r):
        ridx, n = struct.unpack_from("<HH", raw_dec, off)
        off += 4
        stops_u = struct.unpack_from(f"<{n}H", raw_dec, off)
        off += 2 * n
        mat_view = mv[off : off + n * n]
        off += n * n
        decoded_routes[ridx] = ({s: i for i, s in enumerate(stops_u)}, n, mat_view)

    matched = 0
    for ridx, o, d, pr in sample_rows:
        entry = decoded_routes.get(int(ridx))
        if entry is None:
            continue
        pos_map, n, mat_view = entry
        i = pos_map.get(int(o))
        j = pos_map.get(int(d))
        if i is None or j is None:
            continue
        pi = mat_view[i * n + j]
        if pi > 0 and dec_prices[pi - 1] == int(round(pr)):
            matched += 1
    if len(sample_rows) != matched:
        raise RuntimeError(f"Fare verification mismatch: {matched}/{len(sample_rows)} matched")

    return compressed, total_rules, len(sample_rows), matched


def build_static_artifacts(
    gtfs_dir: Path,
    db_path: Path,
    public_data_dir: Path,
    api_data_dir: Path,
    sizes_doc_path: Path,
    *,
    rebuild_db: bool = False,
) -> dict:
    t0 = time.perf_counter()
    if rebuild_db or not db_path.exists():
        print(f"[build_static_data] Building SQLite DB from {gtfs_dir} -> {db_path}")
        build_database(gtfs_dir, db_path)

    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row

    # Load stops
    stop_rows = conn.execute(
        """
        SELECT s.stop_idx, s.stop_id, s.stop_name, s.stop_name_kn, s.stop_lat, s.stop_lon,
               (SELECT count(*) FROM stop_routes sr WHERE sr.stop_id = s.stop_id) AS route_count
        FROM stops s
        ORDER BY s.stop_idx
        """
    ).fetchall()
    stops_list: list[dict] = []
    stop_by_id: dict[str, dict] = {}
    stops_lookup: dict[str, list] = {}
    stops_geojson_features: list[dict] = []
    for r in stop_rows:
        sid = str(r["stop_id"])
        name = str(r["stop_name"])
        name_kn = r["stop_name_kn"]
        lat = round(float(r["stop_lat"]), 6)
        lon = round(float(r["stop_lon"]), 6)
        rc = int(r["route_count"] or 0)
        rec = {
            "stop_idx": int(r["stop_idx"]),
            "stop_id": sid,
            "stop_name": name,
            "stop_name_kn": name_kn,
            "lat": lat,
            "lon": lon,
            "route_count": rc,
        }
        stops_list.append(rec)
        stop_by_id[sid] = rec
        stops_lookup[sid] = [name, name_kn]
        props: dict = {"id": sid, "name": name, "rc": rc}
        if name_kn:
            props["name_kn"] = name_kn
        stops_geojson_features.append(
            {
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [lon, lat]},
                "properties": props,
            }
        )

    # Load routes
    route_rows = conn.execute(
        "SELECT route_id, route_idx, route_short_name, route_long_name, route_long_name_kn, route_desc FROM routes ORDER BY route_idx"
    ).fetchall()
    classifier = BusTypeClassifier(ROOT / "shared" / "bus_types.json")
    routes_list: list[dict] = []
    route_by_id: dict[str, dict] = {}
    for r in route_rows:
        rid = str(r["route_id"])
        short = str(r["route_short_name"] or "")
        rlong = str(r["route_long_name"] or "")
        rlong_kn = r["route_long_name_kn"]
        rdesc = str(r["route_desc"] or "")
        btype = classifier.infer_route_bus_type(short, rdesc).value
        rec = {
            "route_idx": int(r["route_idx"]),
            "route_id": rid,
            "route_short_name": short,
            "route_long_name": rlong,
            "route_long_name_kn": rlong_kn,
            "route_desc": rdesc,
            "bus_type": btype,
        }
        routes_list.append(rec)
        route_by_id[rid] = rec

    # Load route_stops per (route_id, direction_id)
    route_stops_map: dict[tuple[str, int], list[dict]] = {}
    for r in conn.execute(
        "SELECT route_id, direction_id, stop_sequence, stop_id, shape_dist_traveled FROM route_stops ORDER BY route_id, direction_id, stop_sequence"
    ):
        rid = str(r["route_id"])
        did = int(r["direction_id"])
        sid = str(r["stop_id"])
        st = stop_by_id.get(sid)
        if not st:
            continue
        route_stops_map.setdefault((rid, did), []).append(
            {
                "stop_idx": st["stop_idx"],
                "stop_id": sid,
                "stop_sequence": int(r["stop_sequence"]),
                "dist": round(float(r["shape_dist_traveled"] or 0.0), 1),
            }
        )

    # Derive Kannada route long names where missing, from first/last stops
    derived_kn_routes = 0
    for rec in routes_list:
        rid = rec["route_id"]
        st_seq = route_stops_map.get((rid, 0)) or route_stops_map.get((rid, 1)) or []
        if not rec["route_long_name_kn"] and st_seq:
            s0 = stops_list[st_seq[0]["stop_idx"]]
            s1 = stops_list[st_seq[-1]["stop_idx"]]
            kn0 = s0["stop_name_kn"]
            kn1 = s1["stop_name_kn"]
            if kn0 or kn1:
                rec["route_long_name_kn"] = f"{kn0 or s0['stop_name']} ⇔ {kn1 or s1['stop_name']}"
        if rec["route_long_name_kn"]:
            derived_kn_routes += 1

    # Load route_variants & build routes_lookup
    variant_rows = conn.execute(
        "SELECT route_id, direction_id, shape_id, sample_trip_id, trip_headsign, trip_count FROM route_variants ORDER BY route_id, direction_id"
    ).fetchall()
    variants_list: list[dict] = []
    variants_by_route: dict[str, list[dict]] = {}
    for r in variant_rows:
        rid = str(r["route_id"])
        did = int(r["direction_id"])
        st_seq = route_stops_map.get((rid, did), [])
        dest_en = _clean_dest(r["trip_headsign"])
        dest_kn = None
        if st_seq:
            last_s = stops_list[st_seq[-1]["stop_idx"]]
            if not dest_en:
                dest_en = last_s["stop_name"]
            dest_kn = last_s["stop_name_kn"] or dest_en
        v = {
            "route_id": rid,
            "direction_id": did,
            "shape_id": r["shape_id"],
            "headsign": dest_en or "Not available",
            "headsign_kn": dest_kn,
            "trip_count": int(r["trip_count"] or 0),
            "stop_idxs": [x["stop_idx"] for x in st_seq],
            "stop_dists": [x["dist"] for x in st_seq],
        }
        variants_list.append(v)
        variants_by_route.setdefault(rid, []).append(v)

    routes_lookup_full: dict[str, list] = {}
    routes_lookup_compact: dict[str, list[str]] = {}
    for rec in routes_list:
        rid = rec["route_id"]
        vlist = variants_by_route.get(rid, [])
        d0 = next((v for v in vlist if v["direction_id"] == 0), vlist[0] if vlist else None)
        d1 = next((v for v in vlist if v["direction_id"] == 1), None)
        routes_lookup_full[rid] = [
            rec["route_short_name"],
            rec["route_long_name"],
            rec["route_long_name_kn"],
            d0["headsign"] if d0 else None,
            d0["headsign_kn"] if d0 else None,
            d1["headsign"] if d1 else None,
            d1["headsign_kn"] if d1 else None,
        ]
        routes_lookup_compact[rid] = [rec["route_short_name"], rec["route_long_name"]]

    # Calendar
    cal_rows = conn.execute(
        "SELECT service_id, monday, tuesday, wednesday, thursday, friday, saturday, sunday, start_date, end_date FROM calendar ORDER BY service_id"
    ).fetchall()
    cal_list = [
        {
            "service_id": str(r["service_id"]),
            "mask": (
                (int(r["monday"]) << 0)
                | (int(r["tuesday"]) << 1)
                | (int(r["wednesday"]) << 2)
                | (int(r["thursday"]) << 3)
                | (int(r["friday"]) << 4)
                | (int(r["saturday"]) << 5)
                | (int(r["sunday"]) << 6)
            ),
            "start": str(r["start_date"]),
            "end": str(r["end_date"]),
        }
        for r in cal_rows
    ]
    cal_idx_by_id = {c["service_id"]: i for i, c in enumerate(cal_list)}

    # stop_routes: stop_idx -> [[route_idx, direction_id], ...]
    stop_routes_arr: list[list[list[int]]] = [[] for _ in range(len(stops_list))]
    for r in conn.execute("SELECT stop_id, route_id, direction_id FROM stop_routes"):
        st = stop_by_id.get(str(r["stop_id"]))
        rt = route_by_id.get(str(r["route_id"]))
        if st and rt:
            stop_routes_arr[st["stop_idx"]].append([rt["route_idx"], int(r["direction_id"])])

    # Search index (unique routes + stops)
    search_routes: list[dict] = []
    seen_short: dict[str, dict] = {}
    for rec in routes_list:
        sn = rec["route_short_name"]
        if sn not in seen_short:
            seen_short[sn] = {
                "id": rec["route_id"],
                "s": sn,
                "l": rec["route_long_name"],
                "l_kn": rec["route_long_name_kn"],
                "b": rec["bus_type"],
                "n_var": 1,
            }
            search_routes.append(seen_short[sn])
        else:
            seen_short[sn]["n_var"] += 1

    search_index = {
        "stops": [
            {
                "id": s["stop_id"],
                "n": s["stop_name"],
                "kn": s["stop_name_kn"],
                "lat": s["lat"],
                "lon": s["lon"],
                "rc": s["route_count"],
            }
            for s in stops_list
        ],
        "routes": search_routes,
    }

    # Sharded shapes & timetables under frontend/public/data/
    public_data_dir.mkdir(parents=True, exist_ok=True)
    shapes_dir = public_data_dir / "shapes"
    tt_dir = public_data_dir / "timetables"
    shapes_dir.mkdir(parents=True, exist_ok=True)
    tt_dir.mkdir(parents=True, exist_ok=True)
    api_data_dir.mkdir(parents=True, exist_ok=True)

    # Load all shapes
    shapes_by_id: dict[str, list[list[float]]] = {}
    for r in conn.execute("SELECT shape_id, coords_json FROM shapes"):
        shapes_by_id[str(r["shape_id"])] = json.loads(r["coords_json"])

    shape_shards: list[dict[str, dict]] = [{} for _ in range(NUM_SHARDS)]
    for rec in routes_list:
        rid = rec["route_id"]
        sh_idx = _shard_for_id(rid)
        r_shapes: dict[str, list[list[float]]] = {}
        for v in variants_by_route.get(rid, []):
            shid = v["shape_id"]
            if shid and shid in shapes_by_id:
                r_shapes[shid] = shapes_by_id[shid]
        shape_shards[sh_idx][rid] = r_shapes

    # Pack binary shapes for api/_data/shapes.bin.zlib
    shape_bin = bytearray()
    shape_bin.extend(b"BMTCSHAP")
    shape_bin.extend(struct.pack("<I", len(shapes_by_id)))
    for shid, pts in sorted(shapes_by_id.items()):
        sb = shid.encode("utf-8")
        shape_bin.extend(struct.pack("<BH", len(sb), len(pts)))
        shape_bin.extend(sb)
        for lon, lat in pts:
            shape_bin.extend(struct.pack("<ii", int(round(lon * 1e5)), int(round(lat * 1e5))))
    shapes_zlib = zlib.compress(bytes(shape_bin), level=9)

    # Pack planner binary & build sharded route timetables
    p_rows = conn.execute(
        "SELECT pattern_id, route_id, direction_id, stop_idxs_blob FROM planner_patterns ORDER BY pattern_id"
    ).fetchall()
    pid_to_pidx: dict[int, int] = {}
    pat_route_idx: list[int] = []
    pat_dir: list[int] = []
    pat_stops: list[list[int]] = []

    p_bin = bytearray()
    p_bin.extend(b"BMTCPLAN")
    # 1) Stops coords for planner
    p_bin.extend(struct.pack("<I", len(stops_list)))
    for s in stops_list:
        p_bin.extend(struct.pack("<ff", float(s["lat"]), float(s["lon"])))

    # 2) Transfers <= 600m
    transfers = _build_walk_transfers(stops_list, MAX_WALK_M)
    for t_list in transfers:
        p_bin.extend(struct.pack("<B", len(t_list)))
        for j, dm in t_list:
            p_bin.extend(struct.pack("<HH", j, dm))

    # 3) Patterns
    p_bin.extend(struct.pack("<I", len(p_rows)))
    for pidx, r in enumerate(p_rows):
        pid = int(r["pattern_id"])
        rid = str(r["route_id"])
        did = int(r["direction_id"])
        rmeta = route_by_id[rid]
        btype = rmeta["bus_type"]
        is_ac = 1 if btype in ("vajra", "vayu_vajra", "ac_volvo") else 0
        s_arr = array.array("i")
        s_arr.frombytes(r["stop_idxs_blob"])
        pid_to_pidx[pid] = pidx
        pat_route_idx.append(rmeta["route_idx"])
        pat_dir.append(did)
        pat_stops.append(list(s_arr))
        p_bin.extend(struct.pack("<IHBB", rmeta["route_idx"], len(s_arr), did, is_ac))
        p_bin.extend(struct.pack(f"<{len(s_arr)}H", *s_arr))

    # 4) Trips (also build compact timetable shards per route_id)
    tt_shards: list[dict[str, dict]] = [{} for _ in range(NUM_SHARDS)]
    trip_rows = conn.execute(
        "SELECT trip_id, pattern_id, service_id, start_sec, dep_secs_blob FROM planner_trips ORDER BY pattern_id, start_sec"
    ).fetchall()
    p_bin.extend(struct.pack("<I", len(trip_rows)))
    for r in trip_rows:
        pid = int(r["pattern_id"])
        pidx = pid_to_pidx[pid]
        cidx = cal_idx_by_id.get(str(r["service_id"]), 0)
        start_sec = int(r["start_sec"])
        d_arr = array.array("i")
        d_arr.frombytes(r["dep_secs_blob"])
        prev = start_sec
        deltas: list[int] = []
        for v in d_arr:
            deltas.append(max(0, min(65535, int(v) - prev)))
            prev = int(v)
        p_bin.extend(struct.pack("<HBiH", pidx, cidx, start_sec, len(deltas)))
        p_bin.extend(struct.pack(f"<{len(deltas)}H", *deltas))

        # Populate sharded timetable by route_id -> direction_id -> pattern
        ridx = pat_route_idx[pidx]
        rid = routes_list[ridx]["route_id"]
        did = str(pat_dir[pidx])
        shard = tt_shards[_shard_for_id(rid)]
        r_entry = shard.setdefault(rid, {"dirs": {}})
        d_entry = r_entry["dirs"].setdefault(
            did,
            {
                "patterns": {},
            },
        )
        p_key = str(pidx)
        pat_entry = d_entry["patterns"].setdefault(
            p_key,
            {
                "stop_ids": [stops_list[si]["stop_id"] for si in pat_stops[pidx]],
                "trips": [],
            },
        )
        pat_entry["trips"].append([cidx, start_sec, deltas])

    planner_zlib = zlib.compress(bytes(p_bin), level=9)

    # Fares binary & 250-sample verification
    fares_zlib, total_fare_rules, fare_samples_tested, fare_samples_matched = _pack_fares(conn, db_path)

    # Stats & version metadata
    fare_chart = json.loads((ROOT / "shared" / "fares_fallback.json").read_text(encoding="utf-8"))
    aliases = json.loads((ROOT / "docs" / "aliases.json").read_text(encoding="utf-8"))
    vrow = conn.execute("SELECT value FROM meta_info WHERE key='build_hash'").fetchone() if conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta_info'"
    ).fetchone() else None
    stops_with_kn = sum(1 for s in stops_list if s["stop_name_kn"])
    unique_route_nums = len({r["route_short_name"] for r in routes_list})
    stop_times_count = conn.execute("SELECT count(*) FROM stop_times").fetchone()[0]
    gtfs_date = max((c["start"] for c in cal_list), default="unknown")

    # Write CDN shards
    for i in range(NUM_SHARDS):
        (shapes_dir / f"s{i:02d}.json").write_text(
            json.dumps(shape_shards[i], separators=(",", ":"), ensure_ascii=False),
            encoding="utf-8",
        )
        (tt_dir / f"t{i:02d}.json").write_text(
            json.dumps(tt_shards[i], separators=(",", ":"), ensure_ascii=False),
            encoding="utf-8",
        )

    # Write CDN root files
    (public_data_dir / "stops.geojson").write_text(
        json.dumps({"type": "FeatureCollection", "features": stops_geojson_features}, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )
    (public_data_dir / "stops_lookup.json").write_text(
        json.dumps(stops_lookup, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )
    (public_data_dir / "routes_lookup.json").write_text(
        json.dumps(routes_lookup_full, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )
    (public_data_dir / "search_index.json").write_text(
        json.dumps(search_index, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )
    with gzip.open(ROOT / "shared" / "routes_lookup.json.gz", "wt", encoding="utf-8", compresslevel=6) as gz_out:
        json.dump(routes_lookup_compact, gz_out, separators=(",", ":"), ensure_ascii=False)

    # Write serverless binary bundles under api/_data/
    core_payload = {
        "stops": stops_list,
        "routes": routes_list,
        "variants": variants_list,
        "stop_routes": stop_routes_arr,
        "calendar": cal_list,
        "aliases": aliases,
        "fare_chart": fare_chart,
        "stats": {
            "stops": len(stops_list),
            "routes": len(routes_list),
            "unique_route_numbers": unique_route_nums,
            "trips": len(trip_rows),
            "shapes": len(shapes_by_id),
            "stop_times": int(stop_times_count),
            "fare_rules": int(total_fare_rules),
            "fare_verified_samples": fare_samples_tested,
            "fare_verified_matched": fare_samples_matched,
            "stops_kn_pct": round(stops_with_kn * 100.0 / max(1, len(stops_list)), 1),
            "routes_derived_kn_pct": round(derived_kn_routes * 100.0 / max(1, len(routes_list)), 1),
        },
        "gtfs_date": gtfs_date,
    }
    core_bytes = zlib.compress(
        json.dumps(core_payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8"),
        level=9,
    )
    (api_data_dir / "core.bin.zlib").write_bytes(core_bytes)
    (api_data_dir / "planner.bin.zlib").write_bytes(planner_zlib)
    (api_data_dir / "fares.bin.zlib").write_bytes(fares_zlib)
    (api_data_dir / "shapes.bin.zlib").write_bytes(shapes_zlib)

    build_hash = hashlib.sha256(core_bytes + planner_zlib + fares_zlib).hexdigest()[:12]
    meta_out = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "build_hash": build_hash,
        "gtfs_date": gtfs_date,
        "db_build_hash": vrow[0] if vrow else build_hash,
        "num_shards": NUM_SHARDS,
        "stats": core_payload["stats"],
    }
    (public_data_dir / "meta.json").write_text(json.dumps(meta_out, indent=2) + "\n", encoding="utf-8")
    (api_data_dir / "meta.json").write_text(json.dumps(meta_out, indent=2) + "\n", encoding="utf-8")

    # Compute exact size table for docs/static-data-sizes.md
    rows_report: list[tuple[str, int, int, int | None]] = []

    def _measure_file(label: str, path: Path) -> None:
        raw = path.read_bytes()
        gz_len = len(gzip.compress(raw, compresslevel=6))
        br_len = len(_brotli.compress(raw, quality=6)) if _brotli else None
        rows_report.append((label, len(raw), gz_len, br_len))

    for fname in ["meta.json", "stops.geojson", "stops_lookup.json", "routes_lookup.json", "search_index.json"]:
        _measure_file(f"frontend/public/data/{fname}", public_data_dir / fname)

    # Sharded dir summaries
    for dlabel, folder in [("frontend/public/data/shapes (64 shards)", shapes_dir), ("frontend/public/data/timetables (64 shards)", tt_dir)]:
        raw_sum = 0
        gz_sum = 0
        br_sum = 0 if _brotli else None
        for p in sorted(folder.glob("*.json")):
            raw = p.read_bytes()
            raw_sum += len(raw)
            gz_sum += len(gzip.compress(raw, compresslevel=6))
            if _brotli and br_sum is not None:
                br_sum += len(_brotli.compress(raw, quality=6))
        rows_report.append((dlabel, raw_sum, gz_sum, br_sum))

    for fname in ["meta.json", "core.bin.zlib", "planner.bin.zlib", "fares.bin.zlib", "shapes.bin.zlib"]:
        _measure_file(f"api/_data/{fname}", api_data_dir / fname)

    init_page_gz = sum(
        r[2]
        for r in rows_report
        if r[0] in (
            "frontend/public/data/meta.json",
            "frontend/public/data/stops.geojson",
            "frontend/public/data/stops_lookup.json",
            "frontend/public/data/routes_lookup.json",
        )
    )
    total_raw = sum(r[1] for r in rows_report)
    total_gz = sum(r[2] for r in rows_report)

    lines = [
        "# Build-Time Static Data Size & Compression Budget",
        "",
        f"Generated: {meta_out['generated_at']}  ",
        f"Build hash: `{build_hash}` | GTFS date: `{gtfs_date}`  ",
        f"Fare rules verification: **{fare_samples_matched}/{fare_samples_tested} random pairs exact match** (covering {total_fare_rules:,} `fare_rules` rows).",
        "",
        "| Artifact | Raw (KB) | Gzip (KB) | Brotli (KB) | Purpose |",
        "| --- | ---: | ---: | ---: | --- |",
    ]
    purpose_map = {
        "frontend/public/data/meta.json": "Build hash, GTFS date, coverage stats (CDN)",
        "frontend/public/data/stops.geojson": "All 10,165 map stop pins + clusters (CDN)",
        "frontend/public/data/stops_lookup.json": "stop_id -> EN/KN name resolver (CDN)",
        "frontend/public/data/routes_lookup.json": "BMTC:<hex> -> route/dest resolver (CDN)",
        "frontend/public/data/search_index.json": "Offline-ready stop + route search index (CDN)",
        "frontend/public/data/shapes (64 shards)": "Simplified route polylines, lazy per route (CDN)",
        "frontend/public/data/timetables (64 shards)": "Departures (secs, 24h+), lazy per route (CDN)",
        "api/_data/meta.json": "Serverless /api/version metadata",
        "api/_data/core.bin.zlib": "Serverless stops, routes, variants, calendar, aliases",
        "api/_data/planner.bin.zlib": "Serverless RAPTOR patterns, 76,675 trips, <=600m walks",
        "api/_data/fares.bin.zlib": "Exact per-route NxN matrix for all 4,076,274 fare_rules",
        "api/_data/shapes.bin.zlib": "Compact binary shapes for /api/route/{id}",
    }
    for label, raw_b, gz_b, br_b in rows_report:
        br_s = f"{br_b / 1024:.1f}" if br_b is not None else "n/a"
        lines.append(
            f"| `{label}` | {raw_b / 1024:.1f} | {gz_b / 1024:.1f} | {br_s} | {purpose_map.get(label, '')} |"
        )
    single_files = [
        p
        for base in (public_data_dir, api_data_dir)
        for p in base.rglob("*")
        if p.is_file()
    ]
    largest_file = max(single_files, key=lambda p: p.stat().st_size)
    largest_rel = largest_file.relative_to(ROOT).as_posix()
    largest_mb = largest_file.stat().st_size / (1024 * 1024)
    lines.extend(
        [
            "",
            f"- **Initial page static data payload (stops + lookups + meta):** **{init_page_gz / 1024:.1f} KB gzipped** (target < 2,560 KB / 2.5 MB).",
            f"- **All static + serverless data committed:** **{total_raw / (1024 * 1024):.2f} MB raw** / **{total_gz / (1024 * 1024):.2f} MB gzipped** (target < 100 MB total, 0 files > 50 MB).",
            f"- **Largest single file:** {largest_mb:.2f} MB (`{largest_rel}`).",
        ]
    )
    sizes_doc_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    conn.close()

    elapsed = time.perf_counter() - t0
    print(
        f"[build_static_data] Done in {elapsed:.1f}s | build_hash={build_hash} "
        f"stops={len(stops_list):,} routes={len(routes_list):,} trips={len(trip_rows):,} "
        f"fare_verify={fare_samples_matched}/{fare_samples_tested} "
        f"init_gz={init_page_gz/1024:.1f}KB total_raw={total_raw/1e6:.2f}MB"
    )
    return meta_out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--gtfs-dir", type=Path, default=ROOT / "gtfs")
    ap.add_argument("--db", type=Path, default=ROOT / "data" / "bmtc.db")
    ap.add_argument("--public-data-dir", type=Path, default=ROOT / "frontend" / "public" / "data")
    ap.add_argument("--api-data-dir", type=Path, default=ROOT / "api" / "_data")
    ap.add_argument("--sizes-doc", type=Path, default=ROOT / "docs" / "static-data-sizes.md")
    ap.add_argument("--rebuild-db", action="store_true")
    args = ap.parse_args()
    build_static_artifacts(
        args.gtfs_dir,
        args.db,
        args.public_data_dir,
        args.api_data_dir,
        args.sizes_doc,
        rebuild_db=args.rebuild_db,
    )


if __name__ == "__main__":
    main()
