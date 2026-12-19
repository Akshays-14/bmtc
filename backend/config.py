"""Centralized environment-driven configuration for the BMTC backend."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent


def _resolve_path(raw: str, default_rel: str) -> Path:
    value = raw.strip() if raw else default_rel
    p = Path(value)
    return p if p.is_absolute() else (ROOT_DIR / p)


@dataclass(frozen=True)
class Settings:
    db_path: Path
    gtfs_dir: Path
    snapshot_path: Path
    eta_log_path: Path
    bus_types_path: Path
    helplines_path: Path
    fares_fallback_path: Path
    frontend_dist_dir: Path
    live_vehicles_url: str
    live_info_url: str
    live_trip_updates_url: str
    poll_interval_seconds: float
    upstream_timeout_seconds: float
    cors_origins: tuple[str, ...]
    enable_poller: bool
    enable_debug_endpoints: bool
    live_stale_fix_seconds: int
    live_hide_fix_seconds: int
    live_max_jump_mps: float
    live_min_jitter_m: float
    planner_max_walk_m: float
    planner_max_transfer_wait_s: int
    planner_timeout_s: float
    holidays: frozenset[str]
    env_mode: str = "development"
    build_hash: str = "dev"
    live_vehicle_positions_url: str = "https://maps.reclaim.city/bengaluru/rt/vehicle_positions.json"
    source_stale_threshold_seconds: float = 60.0
    source_min_healthy_buses: int = 10
    history_db_path: Path = ROOT_DIR / "data" / "history.db"
    history_sample_seconds: float = 45.0
    history_retention_days: int = 14
    history_max_mb: float = 250.0
    alert_webhook_url: str = ""
    log_dir: Path = ROOT_DIR / "logs"
    rate_limit_live_rpm: int = 120
    rate_limit_search_rpm: int = 90
    rate_limit_plan_rpm: int = 30
    bus_models_path: Path = ROOT_DIR / "shared" / "bus_models.json"
    aliases_path: Path = ROOT_DIR / "docs" / "aliases.json"
    enable_3d_buses: bool = True
    live_3d_max_buses: int = 400
    serverless: bool = False
    routes_lookup_path: Path = ROOT_DIR / "shared" / "routes_lookup.json.gz"
    api_data_dir: Path = ROOT_DIR / "api" / "_data"
    disable_reclaim_upstream: bool = False


def _detect_build_hash(frontend_dist_dir: Path, api_data_dir: Path | None = None) -> str:
    env_hash = os.getenv("BMTC_BUILD_HASH", "").strip()
    if env_hash:
        return env_hash
    if api_data_dir is not None:
        meta_file = api_data_dir / "meta.json"
        if meta_file.exists():
            try:
                import json

                meta = json.loads(meta_file.read_text(encoding="utf-8"))
                bh = str(meta.get("build_hash") or "").strip()
                if bh:
                    return bh
            except Exception:
                pass
    sw_file = frontend_dist_dir / "sw.js"
    if sw_file.exists():
        try:
            head = sw_file.read_text(encoding="utf-8", errors="ignore")[:120]
            if 'SW_VERSION = "' in head:
                return head.split('SW_VERSION = "', 1)[1].split('"', 1)[0]
        except Exception:
            pass
    return "dev"


def load_settings() -> Settings:
    is_serverless = (
        os.getenv("VERCEL", "").strip() == "1"
        or bool(os.getenv("VERCEL_ENV", "").strip())
        or bool(os.getenv("AWS_LAMBDA_FUNCTION_NAME", "").strip())
    )
    tmp_data_dir = Path("/tmp/bmtc-live") if os.name != "nt" else ROOT_DIR / "data"
    env_mode = os.getenv(
        "BMTC_ENV", "production" if is_serverless else "development"
    ).strip().lower()
    default_cors = (
        ""
        if env_mode == "production"
        else "http://localhost:5173,http://127.0.0.1:5173"
    )
    cors_raw = os.getenv("BMTC_CORS_ORIGINS", default_cors)
    cors_origins = tuple(o.strip() for o in cors_raw.split(",") if o.strip())
    holidays_raw = os.getenv("BMTC_HOLIDAYS", "")
    holidays = frozenset(h.strip() for h in holidays_raw.split(",") if h.strip())
    frontend_dist_dir = _resolve_path(
        os.getenv("BMTC_FRONTEND_DIST", ""), "frontend/dist"
    )
    default_debug = "false" if env_mode == "production" else "true"
    default_poller = "false"
    api_data_dir = _resolve_path(os.getenv("BMTC_API_DATA_DIR", ""), "api/_data")
    default_snapshot = str(tmp_data_dir / "live_snapshot.json") if is_serverless else "data/live_snapshot.json"
    default_eta_log = str(tmp_data_dir / "eta_log.db") if is_serverless else "data/eta_log.db"
    default_history_db = str(tmp_data_dir / "history.db") if is_serverless else "data/history.db"
    default_log_dir = str(tmp_data_dir / "logs") if is_serverless else "logs"
    default_hist_max = "25" if is_serverless else "250"
    return Settings(
        db_path=_resolve_path(os.getenv("BMTC_DB_PATH", ""), "data/bmtc.db"),
        gtfs_dir=_resolve_path(os.getenv("BMTC_GTFS_DIR", ""), "gtfs"),
        snapshot_path=_resolve_path(
            os.getenv("BMTC_SNAPSHOT_PATH", ""), default_snapshot
        ),
        eta_log_path=_resolve_path(
            os.getenv("BMTC_ETA_LOG_PATH", ""), default_eta_log
        ),
        bus_types_path=_resolve_path(
            os.getenv("BMTC_BUS_TYPES_PATH", ""), "shared/bus_types.json"
        ),
        helplines_path=_resolve_path(
            os.getenv("BMTC_HELPLINES_PATH", ""), "shared/helplines.json"
        ),
        fares_fallback_path=_resolve_path(
            os.getenv("BMTC_FARES_FALLBACK_PATH", ""), "shared/fares_fallback.json"
        ),
        frontend_dist_dir=frontend_dist_dir,
        live_vehicles_url=os.getenv(
            "BMTC_LIVE_VEHICLES_URL",
            "https://maps.reclaim.city/bengaluru/live/vehicles.json",
        ),
        live_info_url=os.getenv(
            "BMTC_LIVE_INFO_URL",
            "https://maps.reclaim.city/bengaluru/rt/vehicles_info.json",
        ),
        live_trip_updates_url=os.getenv(
            "BMTC_LIVE_TRIP_UPDATES_URL",
            "" if is_serverless else "https://maps.reclaim.city/bengaluru/rt/trip_updates.json",
        ),
        poll_interval_seconds=float(
            os.getenv("BMTC_POLL_INTERVAL_SECONDS", "5")
        ),
        upstream_timeout_seconds=float(
            os.getenv("BMTC_UPSTREAM_TIMEOUT_SECONDS", "10")
        ),
        cors_origins=cors_origins,
        enable_poller=os.getenv("BMTC_ENABLE_POLLER", default_poller).lower()
        not in ("0", "false", "no"),
        enable_debug_endpoints=os.getenv(
            "BMTC_ENABLE_DEBUG_ENDPOINTS", default_debug
        ).lower()
        not in ("0", "false", "no"),
        live_stale_fix_seconds=int(os.getenv("BMTC_STALE_FIX_SECONDS", "180")),
        live_hide_fix_seconds=int(os.getenv("BMTC_HIDE_FIX_SECONDS", "900")),
        live_max_jump_mps=float(os.getenv("BMTC_MAX_JUMP_MPS", "40.0")),
        live_min_jitter_m=float(os.getenv("BMTC_MIN_JITTER_M", "8.0")),
        planner_max_walk_m=float(os.getenv("BMTC_PLANNER_MAX_WALK_M", "600")),
        planner_max_transfer_wait_s=int(
            os.getenv("BMTC_PLANNER_MAX_TRANSFER_WAIT_S", "1800")
        ),
        planner_timeout_s=float(os.getenv("BMTC_PLANNER_TIMEOUT_S", "1.2")),
        holidays=holidays,
        env_mode=env_mode,
        build_hash=_detect_build_hash(frontend_dist_dir, api_data_dir),
        live_vehicle_positions_url=os.getenv(
            "BMTC_LIVE_VEHICLE_POSITIONS_URL",
            "https://maps.reclaim.city/bengaluru/rt/vehicle_positions.json",
        ),
        source_stale_threshold_seconds=float(
            os.getenv("BMTC_PRIMARY_STALE_SECONDS", "60")
        ),
        source_min_healthy_buses=int(os.getenv("BMTC_MIN_HEALTHY_BUSES", "10")),
        history_db_path=_resolve_path(
            os.getenv("BMTC_HISTORY_DB_PATH", ""), default_history_db
        ),
        history_sample_seconds=float(
            os.getenv("BMTC_HISTORY_SAMPLE_SECONDS", "90")
        ),
        history_retention_days=int(
            os.getenv("BMTC_HISTORY_RETENTION_DAYS", "14")
        ),
        history_max_mb=float(os.getenv("BMTC_HISTORY_MAX_MB", default_hist_max)),
        alert_webhook_url=os.getenv("BMTC_ALERT_WEBHOOK_URL", "").strip(),
        log_dir=_resolve_path(os.getenv("BMTC_LOG_DIR", ""), default_log_dir),
        rate_limit_live_rpm=int(os.getenv("BMTC_RL_LIVE_RPM", "120")),
        rate_limit_search_rpm=int(os.getenv("BMTC_RL_SEARCH_RPM", "90")),
        rate_limit_plan_rpm=int(os.getenv("BMTC_RL_PLAN_RPM", "30")),
        bus_models_path=_resolve_path(
            os.getenv("BMTC_BUS_MODELS_PATH", ""), "shared/bus_models.json"
        ),
        aliases_path=_resolve_path(
            os.getenv("BMTC_ALIASES_PATH", ""), "docs/aliases.json"
        ),
        enable_3d_buses=(
            os.getenv("ENABLE_3D_BUSES", os.getenv("BMTC_ENABLE_3D_BUSES", "true")).lower()
            not in ("0", "false", "no")
            and os.getenv("VITE_ENABLE_RECLAIM_MODELS", "true").lower()
            not in ("0", "false", "no")
        ),
        live_3d_max_buses=int(os.getenv("BMTC_3D_MAX_BUSES", "400")),
        serverless=is_serverless,
        routes_lookup_path=_resolve_path(
            os.getenv("BMTC_ROUTES_LOOKUP_PATH", ""), "shared/routes_lookup.json.gz"
        ),
        api_data_dir=api_data_dir,
        disable_reclaim_upstream=os.getenv("DISABLE_RECLAIM_UPSTREAM", "0").strip().lower()
        in ("1", "true", "yes"),
    )
