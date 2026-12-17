"""Bounded position & poll-health history logging into separate data/history.db."""

from __future__ import annotations

import logging
import os
import sqlite3
import time
from pathlib import Path
from typing import Any

from backend.models import Bus

logger = logging.getLogger("bmtc.history_logger")

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS position_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_no TEXT NOT NULL,
    route_no TEXT,
    route_id TEXT,
    bus_type TEXT NOT NULL,
    source TEXT NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    speed REAL,
    in_service INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pos_hist_ts ON position_history(recorded_at);
CREATE INDEX IF NOT EXISTS idx_pos_hist_veh_ts ON position_history(vehicle_no, recorded_at);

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


class HistoryLogger:
    """Stores sampled vehicle positions and poll health with age + size caps.

    Privacy: logs vehicle registration IDs and telemetry only; zero user/PII data.
    """

    def __init__(
        self,
        db_path: Path,
        *,
        sample_seconds: float = 45.0,
        retention_days: int = 14,
        max_mb: float = 250.0,
        cleanup_interval_seconds: float = 1800.0,
    ) -> None:
        self.db_path = db_path
        self.sample_seconds = max(10.0, float(sample_seconds))
        self.retention_days = max(1, int(retention_days))
        self.max_mb = max(5.0, float(max_mb))
        self.cleanup_interval_seconds = max(60.0, float(cleanup_interval_seconds))
        self._last_sampled_at: dict[str, float] = {}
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
            self._initialized = True
        return conn

    def _file_size_mb(self) -> float:
        total_bytes = 0
        for suffix in ("", "-wal", "-shm"):
            p = Path(f"{self.db_path}{suffix}")
            if p.exists():
                total_bytes += p.stat().st_size
        return round(total_bytes / (1024 * 1024), 3)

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
        """Record poll health and sampled vehicle positions; periodically enforce bounds."""
        now_ep = float(now_epoch if now_epoch is not None else time.time())
        ts_int = int(round(now_ep))
        to_insert: list[tuple[Any, ...]] = []

        if ok and buses:
            for b in buses:
                veh = b.vehicle_no.upper()
                last_s = self._last_sampled_at.get(veh, 0.0)
                if now_ep - last_s < self.sample_seconds:
                    continue
                self._last_sampled_at[veh] = now_ep
                to_insert.append(
                    (
                        veh,
                        b.route_no,
                        b.route_id,
                        b.bus_type.value,
                        b.source,
                        b.lat,
                        b.lon,
                        b.speed,
                        1 if b.in_service else 0,
                        ts_int,
                    )
                )

            if len(self._last_sampled_at) > 25000:
                cutoff_map = now_ep - max(600.0, self.sample_seconds * 10.0)
                self._last_sampled_at = {
                    k: v for k, v in self._last_sampled_at.items() if v >= cutoff_map
                }

        in_svc = sum(1 for b in buses if b.in_service)
        try:
            with self._connect() as conn:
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
                if to_insert:
                    conn.executemany(
                        """
                        INSERT INTO position_history (
                            vehicle_no, route_no, route_id, bus_type, source,
                            lat, lon, speed, in_service, recorded_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        to_insert,
                    )
        except Exception as exc:
            logger.warning("history_write_failed error=%s", exc)
            return 0

        if now_ep - self._last_cleanup_at >= self.cleanup_interval_seconds:
            self._last_cleanup_at = now_ep
            self.cleanup(now_epoch=now_ep)

        return len(to_insert)

    def cleanup(self, now_epoch: float | None = None) -> dict[str, int]:
        """Delete rows older than retention_days and trim oldest batch if exceeding max_mb."""
        now_ep = float(now_epoch if now_epoch is not None else time.time())
        cutoff_ts = int(now_ep - (self.retention_days * 86400))
        deleted_pos = 0
        deleted_polls = 0
        trimmed_cap = 0

        try:
            with self._connect() as conn:
                cur1 = conn.execute(
                    "DELETE FROM position_history WHERE recorded_at < ?",
                    (cutoff_ts,),
                )
                deleted_pos = int(cur1.rowcount or 0)
                cur2 = conn.execute(
                    "DELETE FROM feed_poll_history WHERE recorded_at < ?",
                    (cutoff_ts,),
                )
                deleted_polls = int(cur2.rowcount or 0)

                if self._file_size_mb() > self.max_mb:
                    row = conn.execute(
                        "SELECT COUNT(*) AS n, MIN(id) AS min_id, MAX(id) AS max_id FROM position_history"
                    ).fetchone()
                    if row and row["n"] and row["n"] > 100:
                        batch_cut = int(row["min_id"]) + max(
                            1, (int(row["max_id"]) - int(row["min_id"])) // 4
                        )
                        cur3 = conn.execute(
                            "DELETE FROM position_history WHERE id <= ?",
                            (batch_cut,),
                        )
                        trimmed_cap = int(cur3.rowcount or 0)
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
        """Return measured row counts, storage size, and daily growth estimates."""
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
        with self._connect() as conn:
            pos_row = conn.execute(
                "SELECT COUNT(*) AS n, MIN(recorded_at) AS min_ts, MAX(recorded_at) AS max_ts FROM position_history"
            ).fetchone()
            poll_n = int(conn.execute("SELECT COUNT(*) FROM feed_poll_history").fetchone()[0])

        pos_n = int(pos_row["n"] or 0)
        min_ts = pos_row["min_ts"]
        max_ts = pos_row["max_ts"]
        size_mb = self._file_size_mb()

        span_days = (
            max(1.0 / 24.0, (int(max_ts) - int(min_ts)) / 86400.0)
            if (min_ts is not None and max_ts is not None and int(max_ts) > int(min_ts))
            else 0.0
        )
        rows_per_day = int(round(pos_n / span_days)) if span_days > 0 else 0
        # Estimate ~95 bytes/row (data + 2 indexes) when DB span is small and overhead dominates page allocations
        mb_per_day = (
            round(max(size_mb / span_days, (rows_per_day * 95.0) / (1024 * 1024)), 2)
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
            "span_hours": round(span_days * 24.0, 2),
            "rows_per_day_est": rows_per_day,
            "mb_per_day_est": mb_per_day,
            "projected_retention_mb": round(min(self.max_mb, mb_per_day * self.retention_days), 1),
        }
