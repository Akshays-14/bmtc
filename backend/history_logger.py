"""Bounded, zlib-compressed position & poll-health history logging into data/history.db."""

from __future__ import annotations

import logging
import math
import sqlite3
import struct
import time
import zlib
from contextlib import closing
from pathlib import Path
from typing import Any

from backend.models import Bus

logger = logging.getLogger("bmtc.history_logger")

# Compact binary record per sampled point:
#   <IIiiH (18 bytes raw -> ~5-6 bytes compressed per point in batch):
#   veh_dim_id (u32), route_dim_id (u32), lat_1e5 (i32), lon_1e5 (i32), speed_dm_s (u16)
_POINT_STRUCT = struct.Struct("<IIiiH")

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS dim_vehicles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_no TEXT UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS dim_routes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    route_no TEXT UNIQUE NOT NULL
);
CREATE TABLE IF NOT EXISTS position_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    min_ts INTEGER NOT NULL,
    max_ts INTEGER NOT NULL,
    row_count INTEGER NOT NULL,
    payload BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pos_chunks_ts ON position_chunks(max_ts);

CREATE TABLE IF NOT EXISTS feed_poll_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recorded_at INTEGER NOT NULL,
    source TEXT NOT NULL,
    ok INTEGER NOT NULL,
    bus_count INTEGER NOT NULL,
    in_service_count INTEGER NOT NULL,
    age_seconds REAL,
    error TEXT
);
CREATE INDEX IF NOT EXISTS idx_feed_poll_ts ON feed_poll_history(recorded_at);
"""


def _approx_dist_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    d_lat = (lat2 - lat1) * 111320.0
    d_lon = (lon2 - lon1) * 111320.0 * math.cos(math.radians((lat1 + lat2) * 0.5))
    return math.hypot(d_lat, d_lon)


class HistoryLogger:
    """Stores compressed sampled in-service vehicle positions & poll health with age + size caps.

    Privacy: logs vehicle registration IDs and telemetry only; zero user/PII data.
    """

    def __init__(
        self,
        db_path: Path,
        *,
        sample_seconds: float = 90.0,
        retention_days: int = 14,
        max_mb: float = 250.0,
        cleanup_interval_seconds: float = 1800.0,
        min_move_m: float = 35.0,
        heartbeat_seconds: float = 180.0,
    ) -> None:
        self.db_path = db_path
        self.sample_seconds = max(10.0, float(sample_seconds))
        self.retention_days = max(1, int(retention_days))
        self.max_mb = max(5.0, float(max_mb))
        self.cleanup_interval_seconds = max(60.0, float(cleanup_interval_seconds))
        self.min_move_m = max(0.0, float(min_move_m))
        self.heartbeat_seconds = max(self.sample_seconds, float(heartbeat_seconds))
        # veh_no -> (last_ts, last_lat, last_lon)
        self._last_sampled: dict[str, tuple[float, float, float]] = {}
        self._veh_id_cache: dict[str, int] = {}
        self._route_id_cache: dict[str, int] = {}
        self._last_cleanup_at: float = 0.0
        self._initialized = False

    def _connect(self) -> sqlite3.Connection:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.db_path, timeout=5.0)
        conn.row_factory = sqlite3.Row
        if not self._initialized:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.executescript(_SCHEMA_SQL)
            for r in conn.execute("SELECT id, vehicle_no FROM dim_vehicles"):
                self._veh_id_cache[r[1]] = int(r[0])
            for r in conn.execute("SELECT id, route_no FROM dim_routes"):
                self._route_id_cache[r[1]] = int(r[0])
            self._initialized = True
        return conn

    def _file_size_mb(self) -> float:
        total_bytes = 0
        for suffix in ("", "-wal", "-shm"):
            p = Path(f"{self.db_path}{suffix}")
            if p.exists():
                total_bytes += p.stat().st_size
        return round(total_bytes / (1024 * 1024), 3)

    def _get_or_create_veh_ids(self, conn: sqlite3.Connection, vehs: set[str]) -> None:
        missing = [v for v in vehs if v not in self._veh_id_cache]
        if not missing:
            return
        conn.executemany("INSERT OR IGNORE INTO dim_vehicles(vehicle_no) VALUES (?)", [(v,) for v in missing])
        for v in missing:
            row = conn.execute("SELECT id FROM dim_vehicles WHERE vehicle_no=?", (v,)).fetchone()
            if row:
                self._veh_id_cache[v] = int(row[0])

    def _get_or_create_route_ids(self, conn: sqlite3.Connection, routes: set[str]) -> None:
        missing = [r for r in routes if r not in self._route_id_cache]
        if not missing:
            return
        conn.executemany("INSERT OR IGNORE INTO dim_routes(route_no) VALUES (?)", [(r,) for r in missing])
        for r in missing:
            row = conn.execute("SELECT id FROM dim_routes WHERE route_no=?", (r,)).fetchone()
            if row:
                self._route_id_cache[r] = int(row[0])

    def record_poll(
        self,
        buses: list[Bus],
        *,
        source: str,
        ok: bool,
        age_seconds: float | None,
        error: str | None,
        now_epoch: float | None = None,
    ) -> int:
        """Record poll health & compressed in-service delta positions; enforce age/MB caps."""
        now_ep = float(now_epoch if now_epoch is not None else time.time())
        ts_int = int(round(now_ep))
        candidates: list[tuple[str, str, int, int, int]] = []

        if ok and buses:
            for b in buses:
                if not b.in_service:
                    continue
                veh = b.vehicle_no.upper()
                prev = self._last_sampled.get(veh)
                if prev is not None:
                    dt = now_ep - prev[0]
                    if dt < self.sample_seconds:
                        continue
                    if dt < self.heartbeat_seconds and _approx_dist_m(prev[1], prev[2], b.lat, b.lon) < self.min_move_m:
                        continue
                self._last_sampled[veh] = (now_ep, b.lat, b.lon)
                rno = (b.route_no or "").strip()
                lat_q = int(round(b.lat * 100000.0))
                lon_q = int(round(b.lon * 100000.0))
                spd_dm = int(max(0, min(65535, round((b.speed or 0.0) * 10.0))))
                candidates.append((veh, rno, lat_q, lon_q, spd_dm))

            if len(self._last_sampled) > 25000:
                cutoff_map = now_ep - max(900.0, self.heartbeat_seconds * 4.0)
                self._last_sampled = {
                    k: v for k, v in self._last_sampled.items() if v[0] >= cutoff_map
                }

        in_svc = sum(1 for b in buses if b.in_service)
        try:
            with closing(self._connect()) as conn:
                with conn:
                    conn.execute(
                        """
                        INSERT INTO feed_poll_history (
                            recorded_at, source, ok, bus_count, in_service_count, age_seconds, error
                        ) VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            ts_int,
                            source,
                            1 if ok else 0,
                            len(buses),
                            in_svc,
                            age_seconds,
                            error,
                        ),
                    )
                    if candidates:
                        self._get_or_create_veh_ids(conn, {c[0] for c in candidates})
                        self._get_or_create_route_ids(conn, {c[1] for c in candidates})
                        buf = bytearray(len(candidates) * _POINT_STRUCT.size)
                        offset = 0
                        for veh, rno, lat_q, lon_q, spd_dm in candidates:
                            vid = self._veh_id_cache.get(veh, 0)
                            rid = self._route_id_cache.get(rno, 0)
                            _POINT_STRUCT.pack_into(buf, offset, vid, rid, lat_q, lon_q, spd_dm)
                            offset += _POINT_STRUCT.size
                        compressed = zlib.compress(bytes(buf), level=6)
                        conn.execute(
                            "INSERT INTO position_chunks (min_ts, max_ts, row_count, payload) VALUES (?, ?, ?, ?)",
                            (ts_int, ts_int, len(candidates), compressed),
                        )
        except Exception as exc:
            logger.warning("history_write_failed error=%s", exc)
            return 0

        if now_ep - self._last_cleanup_at >= self.cleanup_interval_seconds:
            self._last_cleanup_at = now_ep
            self.cleanup(now_epoch=now_ep)

        return len(candidates)

    def cleanup(self, now_epoch: float | None = None) -> dict[str, int]:
        """Delete chunks older than retention_days and trim oldest batch if exceeding max_mb."""
        now_ep = float(now_epoch if now_epoch is not None else time.time())
        cutoff_ts = int(now_ep - (self.retention_days * 86400))
        deleted_pos = 0
        deleted_polls = 0
        trimmed_cap = 0

        try:
            with closing(self._connect()) as conn:
                with conn:
                    old_sum = conn.execute(
                        "SELECT COALESCE(SUM(row_count), 0) FROM position_chunks WHERE max_ts < ?",
                        (cutoff_ts,),
                    ).fetchone()[0]
                    conn.execute("DELETE FROM position_chunks WHERE max_ts < ?", (cutoff_ts,))
                    deleted_pos += int(old_sum or 0)

                    # Also drop any legacy bloated pre-Phase6B position_history rows cleanly
                    has_legacy = conn.execute(
                        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='position_history'"
                    ).fetchone()
                    if has_legacy:
                        cur_leg = conn.execute("DELETE FROM position_history WHERE recorded_at < ?", (cutoff_ts,))
                        deleted_pos += int(cur_leg.rowcount or 0)

                    cur2 = conn.execute(
                        "DELETE FROM feed_poll_history WHERE recorded_at < ?",
                        (cutoff_ts,),
                    )
                    deleted_polls = int(cur2.rowcount or 0)

                    if self._file_size_mb() > self.max_mb:
                        if has_legacy:
                            conn.execute("DROP TABLE position_history")
                            conn.execute("VACUUM")
                        row = conn.execute(
                            "SELECT COUNT(*) AS n, MIN(id) AS min_id, MAX(id) AS max_id FROM position_chunks"
                        ).fetchone()
                        if row and row["n"] and row["n"] > 4 and self._file_size_mb() > self.max_mb:
                            batch_cut = int(row["min_id"]) + max(
                                1, (int(row["max_id"]) - int(row["min_id"])) // 4
                            )
                            tsum = conn.execute(
                                "SELECT COALESCE(SUM(row_count), 0) FROM position_chunks WHERE id <= ?",
                                (batch_cut,),
                            ).fetchone()[0]
                            conn.execute("DELETE FROM position_chunks WHERE id <= ?", (batch_cut,))
                            trimmed_cap = int(tsum or 0)
                        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except Exception as exc:
            logger.warning("history_cleanup_failed error=%s", exc)

        if deleted_pos or deleted_polls or trimmed_cap:
            logger.info(
                "history_cleanup deleted_pos=%d deleted_polls=%d trimmed_cap=%d size_mb=%.2f",
                deleted_pos,
                deleted_polls,
                trimmed_cap,
                self._file_size_mb(),
            )
        return {
            "deleted_positions": deleted_pos,
            "deleted_polls": deleted_polls,
            "trimmed_for_cap": trimmed_cap,
        }

    def get_metrics(self) -> dict[str, Any]:
        """Return measured row counts, compressed storage size, and daily growth estimates."""
        if not self.db_path.exists():
            return {
                "size_mb": 0.0,
                "position_rows": 0,
                "poll_rows": 0,
                "retention_days": self.retention_days,
                "max_mb": self.max_mb,
                "sample_seconds": self.sample_seconds,
                "rows_per_day_est": 0,
                "mb_per_day_est": 0.0,
                "projected_retention_mb": 0.0,
            }
        with closing(self._connect()) as conn:
            pos_row = conn.execute(
                "SELECT COALESCE(SUM(row_count), 0) AS n, COALESCE(SUM(LENGTH(payload)), 0) AS blob_b, MIN(min_ts) AS min_ts, MAX(max_ts) AS max_ts FROM position_chunks"
            ).fetchone()
            poll_n = int(conn.execute("SELECT COUNT(*) FROM feed_poll_history").fetchone()[0])

        pos_n = int(pos_row["n"] or 0)
        blob_bytes = int(pos_row["blob_b"] or 0)
        min_ts = pos_row["min_ts"]
        max_ts = pos_row["max_ts"]
        size_mb = self._file_size_mb()

        span_days = (
            max(1.0 / 24.0, (int(max_ts) - int(min_ts)) / 86400.0)
            if (min_ts is not None and max_ts is not None and int(max_ts) > int(min_ts))
            else 0.0
        )
        rows_per_day = int(round(pos_n / span_days)) if span_days > 0 else 0
        bytes_per_row = (blob_bytes / pos_n) if pos_n > 0 else 6.0
        mb_per_day = (
            round((rows_per_day * max(5.5, bytes_per_row)) / (1024 * 1024), 2)
            if span_days > 0
            else 0.0
        )
        return {
            "size_mb": size_mb,
            "position_rows": pos_n,
            "poll_rows": poll_n,
            "retention_days": self.retention_days,
            "max_mb": self.max_mb,
            "sample_seconds": self.sample_seconds,
            "bytes_per_row_compressed": round(bytes_per_row, 2),
            "span_hours": round(span_days * 24.0, 2),
            "rows_per_day_est": rows_per_day,
            "mb_per_day_est": mb_per_day,
            "projected_retention_mb": round(min(self.max_mb, mb_per_day * self.retention_days), 1),
        }
