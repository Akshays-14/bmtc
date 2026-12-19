"""Log predicted stop arrivals vs observed bus passages for ETA calibration."""

from __future__ import annotations

import logging
import sqlite3
from pathlib import Path
from typing import Any

from backend.db import DatabaseStore, haversine_m
from backend.models import Bus

logger = logging.getLogger("bmtc.eta_tracker")

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS eta_observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_no TEXT NOT NULL,
    route_id TEXT,
    stop_id TEXT NOT NULL,
    eta_label TEXT NOT NULL,
    predicted_at REAL NOT NULL,
    predicted_arrival_at REAL NOT NULL,
    observed_arrival_at REAL NOT NULL,
    error_seconds REAL NOT NULL,
    abs_error_seconds REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_eta_obs_label ON eta_observations(eta_label);
CREATE INDEX IF NOT EXISTS idx_eta_obs_ts ON eta_observations(observed_arrival_at);
"""


class EtaAccuracyLogger:
    """Tracks predicted stop arrival timestamps and records actual stop passages."""

    def __init__(
        self,
        db_path: Path,
        *,
        arrival_radius_m: float = 110.0,
        min_horizon_s: int = 30,
        max_horizon_s: int = 900,
    ) -> None:
        self.db_path = db_path
        self.arrival_radius_m = arrival_radius_m
        self.min_horizon_s = min_horizon_s
        self.max_horizon_s = max_horizon_s
        self._pending: dict[tuple[str, str], dict[str, Any]] = {}
        self._last_observed: dict[tuple[str, str], float] = {}
        self._initialized = False

    def _ensure_db(self) -> None:
        if self._initialized:
            return
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(self.db_path, timeout=5.0) as conn:
            conn.executescript(_SCHEMA_SQL)
        self._initialized = True

    def record_poll(
        self,
        buses: list[Bus],
        db_store: DatabaseStore,
        now_epoch: float,
    ) -> int:
        """Compare active buses against pending predictions and record new horizons."""
        to_insert: list[tuple[Any, ...]] = []
        active_by_vehicle: dict[str, Bus] = {}

        for bus in buses:
            if not bus.in_service:
                continue
            # Ignore parked layover buses that explicitly report 0 speed at terminal before trip start
            if bus.speed is not None and bus.speed < 0.3 and (bus.fix_age_seconds or 0) > 60:
                continue
            veh = bus.vehicle_no.upper()
            active_by_vehicle[veh] = bus
            for up in bus.upcoming_stops[:6]:
                if up.eta_seconds < self.min_horizon_s or up.eta_seconds > self.max_horizon_s:
                    continue
                key = (veh, up.stop_id)
                last_obs = self._last_observed.get(key, 0.0)
                if now_epoch - last_obs < 300.0:
                    continue
                if key not in self._pending:
                    self._pending[key] = {
                        "route_id": bus.route_id,
                        "eta_label": up.eta_label.value,
                        "predicted_at": float(now_epoch),
                        "predicted_arrival_at": float(now_epoch + up.eta_seconds),
                    }

        expired_keys: list[tuple[str, str]] = []
        for key, pred in self._pending.items():
            veh, stop_id = key
            if now_epoch - pred["predicted_at"] > 1500.0:
                expired_keys.append(key)
                continue
            bus = active_by_vehicle.get(veh)
            if bus is None:
                continue
            stop = db_store.get_stop(stop_id)
            if stop is None:
                expired_keys.append(key)
                continue
            dist_m = haversine_m(bus.lat, bus.lon, stop["lat"], stop["lon"])
            if dist_m <= self.arrival_radius_m and (now_epoch - pred["predicted_at"]) >= 15.0:
                err_s = round(float(now_epoch) - float(pred["predicted_arrival_at"]), 1)
                abs_err_s = round(abs(err_s), 1)
                to_insert.append(
                    (
                        veh,
                        pred["route_id"],
                        stop_id,
                        pred["eta_label"],
                        pred["predicted_at"],
                        pred["predicted_arrival_at"],
                        float(now_epoch),
                        err_s,
                        abs_err_s,
                    )
                )
                self._last_observed[key] = float(now_epoch)
                expired_keys.append(key)

        for key in expired_keys:
            self._pending.pop(key, None)

        # Bound cooldown map size
        if len(self._last_observed) > 20000:
            cutoff = now_epoch - 600.0
            self._last_observed = {
                k: ts for k, ts in self._last_observed.items() if ts >= cutoff
            }

        if not to_insert:
            return 0

        try:
            self._ensure_db()
            with sqlite3.connect(self.db_path, timeout=5.0) as conn:
                conn.executemany(
                    """
                    INSERT INTO eta_observations (
                        vehicle_no, route_id, stop_id, eta_label,
                        predicted_at, predicted_arrival_at, observed_arrival_at,
                        error_seconds, abs_error_seconds
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    to_insert,
                )
        except Exception as exc:
            logger.warning("eta_observation_write_failed error=%s", exc)
            return 0

        return len(to_insert)
