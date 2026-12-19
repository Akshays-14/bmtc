"""FastAPI application for BMTC Live Tracking (Phase 1 + Phase 2)."""

from __future__ import annotations

import asyncio
import gzip
import hashlib
import json
import logging
import math
import mimetypes
import time
import uuid

mimetypes.add_type("model/gltf-binary", ".glb")
mimetypes.add_type("application/wasm", ".wasm")
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone
from typing import Any

from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend.alerts import AlertManager
from backend.config import Settings, load_settings
from backend.db import DatabaseStore
from backend.eta_report import compute_eta_report
from backend.eta_tracker import EtaAccuracyLogger
from backend.history_logger import HistoryLogger
from backend.live_poller import LiveFeedPoller
from backend.models import BusModelResolver, BusTypeClassifier, RouteKeyResolver
from backend.planner import JourneyPlanner
from backend.security import (
    TokenBucketRateLimiter,
    configure_structured_logging,
    request_id_var,
)

_IST = timezone(timedelta(hours=5, minutes=30))
_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "geolocation=(self), camera=(), microphone=()",
    "Content-Security-Policy": (
        "default-src 'self'; "
        "script-src 'self' 'wasm-unsafe-eval' blob:; "
        "style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data: blob: https:; "
        "connect-src 'self' https: blob:; "
        "worker-src 'self' blob:; "
        "font-src 'self' data: https:; "
        "object-src 'none'; "
        "base-uri 'self'; "
        "frame-ancestors 'self'"
    ),
}


class ClientErrorReport(BaseModel):
    message: str = Field(..., min_length=1, max_length=300)
    source: str | None = Field(default=None, max_length=120)
    line: int | None = Field(default=None, ge=0, le=1000000)
    component: str | None = Field(default=None, max_length=80)


def _weak_etag(payload_bytes: bytes) -> str:
    return f'W/"{hashlib.sha256(payload_bytes).hexdigest()[:16]}"'


def _parse_bbox(raw: str | None) -> tuple[float, float, float, float] | None:
    if raw is None or not raw.strip():
        return None
    parts = [p.strip() for p in raw.split(",")]
    if len(parts) != 4:
        raise HTTPException(
            status_code=400, detail="bbox must be minLon,minLat,maxLon,maxLat"
        )
    try:
        min_lon, min_lat, max_lon, max_lat = (float(p) for p in parts)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="bbox values must be numeric") from exc
    if not all(math.isfinite(x) for x in (min_lon, min_lat, max_lon, max_lat)):
        raise HTTPException(status_code=400, detail="bbox values must be finite")
    if not (-180.0 <= min_lon <= 180.0 and -180.0 <= max_lon <= 180.0):
        raise HTTPException(status_code=400, detail="bbox longitude out of range")
    if not (-90.0 <= min_lat <= 90.0 and -90.0 <= max_lat <= 90.0):
        raise HTTPException(status_code=400, detail="bbox latitude out of range")
    if min_lon > max_lon or min_lat > max_lat:
        raise HTTPException(
            status_code=400, detail="bbox min coordinates must be <= max coordinates"
        )
    if (max_lon - min_lon) > 2.5 or (max_lat - min_lat) > 2.5:
        raise HTTPException(
            status_code=400, detail="bbox span must not exceed 2.5 degrees"
        )
    return min_lon, min_lat, max_lon, max_lat


def _parse_when(raw: str | None) -> datetime | None:
    if not raw or raw.strip().lower() in ("", "now"):
        return None
    val = raw.strip()
    try:
        dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=_IST)
        return dt.astimezone(_IST)
    except ValueError:
        pass
    # Accept HH:MM or HH:MM:SS for today in IST
    parts = val.split(":")
    if len(parts) in (2, 3):
        try:
            h = int(parts[0])
            m = int(parts[1])
            s = int(parts[2]) if len(parts) == 3 else 0
            now_ist = datetime.now(_IST)
            return now_ist.replace(hour=h % 24, minute=m, second=s, microsecond=0)
        except ValueError:
            pass
    raise HTTPException(status_code=400, detail="Invalid 'when' timestamp format")


def _parse_date(raw: str | None) -> date | None:
    if not raw or not raw.strip():
        return None
    try:
        return date.fromisoformat(raw.strip())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid 'date' (expected YYYY-MM-DD)") from exc


def create_app(
    settings: Settings | None = None,
    *,
    poller_override: LiveFeedPoller | None = None,
) -> FastAPI:
    cfg = settings or load_settings()
    if cfg.env_mode == "production" and cfg.enable_debug_endpoints:
        raise RuntimeError(
            "Startup check failed: BMTC_ENABLE_DEBUG_ENDPOINTS must be false in production."
        )
    if cfg.env_mode == "production" and cfg.model_set == "private":
        raise RuntimeError(
            "Startup check failed: BMTC_MODEL_SET/VITE_MODEL_SET='private' is forbidden in production."
        )

    configure_structured_logging(
        cfg.log_dir
        if (not cfg.serverless and (cfg.env_mode == "production" or cfg.enable_poller))
        else None
    )
    main_logger = logging.getLogger("bmtc.main")
    serverless_poll = cfg.serverless and not cfg.enable_poller and poller_override is None

    db_store = DatabaseStore(
        cfg.db_path,
        fares_fallback_path=cfg.fares_fallback_path,
        holidays=cfg.holidays,
        aliases_path=cfg.aliases_path,
    )
    classifier = BusTypeClassifier(cfg.bus_types_path)
    planner = JourneyPlanner(
        db_store=db_store,
        classifier=classifier,
        max_walk_m=cfg.planner_max_walk_m,
        max_transfer_wait_s=cfg.planner_max_transfer_wait_s,
        timeout_s=cfg.planner_timeout_s,
    )
    eta_logger = None if cfg.serverless else EtaAccuracyLogger(cfg.eta_log_path)
    history_logger = (
        None
        if cfg.serverless
        else HistoryLogger(
            cfg.history_db_path,
            sample_seconds=cfg.history_sample_seconds,
            retention_days=cfg.history_retention_days,
            max_mb=cfg.history_max_mb,
        )
    )
    alert_manager = AlertManager(webhook_url=cfg.alert_webhook_url)
    active_model_set = "private" if (cfg.model_set == "private" and cfg.env_mode != "production") else "original"
    model_resolver = BusModelResolver(cfg.bus_models_path, model_set=active_model_set)
    route_resolver = RouteKeyResolver(cfg.routes_lookup_path)
    poller = poller_override or LiveFeedPoller(
        vehicles_url=cfg.live_vehicles_url,
        info_url=cfg.live_info_url,
        trip_updates_url=cfg.live_trip_updates_url,
        vehicle_positions_url=cfg.live_vehicle_positions_url,
        snapshot_path=cfg.snapshot_path,
        poll_interval_seconds=cfg.poll_interval_seconds,
        timeout_seconds=cfg.upstream_timeout_seconds,
        classifier=classifier,
        db_store=db_store,
        model_resolver=model_resolver,
        route_resolver=route_resolver,
        eta_logger=eta_logger,
        history_logger=history_logger,
        alert_manager=alert_manager,
        stale_fix_seconds=cfg.live_stale_fix_seconds,
        hide_fix_seconds=cfg.live_hide_fix_seconds,
        max_jump_mps=cfg.live_max_jump_mps,
        min_jitter_m=cfg.live_min_jitter_m,
        source_stale_threshold_seconds=cfg.source_stale_threshold_seconds,
        source_min_healthy_buses=cfg.source_min_healthy_buses,
    )

    rate_limiter = TokenBucketRateLimiter(
        {
            "live": (cfg.rate_limit_live_rpm, max(10, cfg.rate_limit_live_rpm // 3))
            if cfg.rate_limit_live_rpm > 0
            else (0, 0),
            "search": (cfg.rate_limit_search_rpm, max(8, cfg.rate_limit_search_rpm // 3))
            if cfg.rate_limit_search_rpm > 0
            else (0, 0),
            "plan": (cfg.rate_limit_plan_rpm, max(5, cfg.rate_limit_plan_rpm // 3))
            if cfg.rate_limit_plan_rpm > 0
            else (0, 0),
            "client_error": (20, 5),
        }
    )
    live_micro_cache: dict[tuple[Any, ...], tuple[float, int, bytes, bytes]] = {}
    search_cache: dict[tuple[float, str, int], dict[str, Any]] = {}
    plan_cache: dict[tuple[Any, ...], tuple[float, dict[str, Any]]] = {}

    helplines_data: dict[str, Any] = {}
    if cfg.helplines_path.exists():
        with open(cfg.helplines_path, "r", encoding="utf-8") as f:
            helplines_data = json.load(f)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if cfg.db_path.exists():
            try:
                planner.ensure_loaded()
            except Exception as exc:
                main_logger.warning("planner_preload_skipped error=%s", exc)
        if cfg.enable_poller and poller_override is None:
            await poller.start()
        try:
            yield
        finally:
            if poller_override is None:
                await poller.stop()
            db_store.close_connections()

    app = FastAPI(
        title="BMTC Live Tracker API",
        version="0.4.0",
        lifespan=lifespan,
    )
    app.state.db_store = db_store
    app.state.poller = poller
    app.state.classifier = classifier
    app.state.planner = planner
    app.state.history_logger = history_logger
    app.state.alert_manager = alert_manager

    class _SecurityAndRateLimitASGI:
        def __init__(self, inner_app):
            self.inner_app = inner_app

        async def __call__(self, scope, receive, send):
            if scope["type"] != "http":
                await self.inner_app(scope, receive, send)
                return

            hdrs = dict(scope.get("headers") or ())
            raw_rid = hdrs.get(b"x-request-id")
            req_id = (
                raw_rid.decode("latin1") if raw_rid else uuid.uuid4().hex[:12]
            )[:32]
            token = request_id_var.set(req_id)

            path = scope.get("path") or ""
            group = None
            if path == "/api/live":
                group = "live"
            elif path == "/api/search":
                group = "search"
            elif path == "/api/plan":
                group = "plan"
            elif path == "/api/client-error":
                group = "client_error"

            try:
                if group is not None:
                    fly_ip = hdrs.get(b"fly-client-ip") or hdrs.get(b"cf-connecting-ip")
                    xff = hdrs.get(b"x-forwarded-for")
                    if fly_ip:
                        client_ip = fly_ip.decode("latin1")
                    elif xff:
                        client_ip = xff.decode("latin1").split(",", 1)[0].strip()
                    else:
                        cl = scope.get("client")
                        client_ip = cl[0] if cl else "unknown"
                    allowed, retry_after = rate_limiter.check(client_ip, group)
                    if not allowed:
                        resp_429 = JSONResponse(
                            status_code=429,
                            content={"detail": "Rate limit exceeded. Try again shortly."},
                            headers={
                                "Retry-After": str(retry_after),
                                "Cache-Control": "no-store",
                                "X-Request-ID": req_id,
                                **_SECURITY_HEADERS,
                            },
                        )
                        await resp_429(scope, receive, send)
                        return

                async def send_wrapped(message):
                    if message["type"] == "http.response.start":
                        headers_list = list(message.get("headers") or ())
                        headers_list.append((b"x-request-id", req_id.encode("latin1")))
                        existing = {k.lower() for k, _ in headers_list}
                        for hdr, val in _SECURITY_HEADERS.items():
                            hl = hdr.lower().encode("latin1")
                            if hl not in existing:
                                headers_list.append((hl, val.encode("latin1")))
                        message["headers"] = headers_list
                    await send(message)

                await self.inner_app(scope, receive, send_wrapped)
            finally:
                request_id_var.reset(token)

    app.add_middleware(GZipMiddleware, minimum_size=500)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(cfg.cors_origins),
        allow_credentials=False,
        allow_methods=["GET", "POST"],
        allow_headers=["*"],
    )
    app.add_middleware(_SecurityAndRateLimitASGI)

    @app.get("/api/health")
    async def health() -> JSONResponse:
        if serverless_poll:
            await poller.ensure_fresh()
        db_ok = db_store.health_check()
        poller_en = cfg.enable_poller and poller_override is None
        live_stats = poller.health_info(poller_enabled=poller_en)
        if cfg.serverless and not db_ok:
            healthy = live_stats["live_count"] > 0 and not live_stats["live_stale"]
            db_status = "missing_serverless"
        else:
            healthy = db_ok and live_stats["poller_alive"]
            db_status = "ok" if db_ok else "error"
        body: dict[str, Any] = {
            "db": db_status,
            "build_hash": cfg.build_hash,
            "env": cfg.env_mode,
            "serverless": cfg.serverless,
            **live_stats,
        }
        return JSONResponse(
            content=body,
            status_code=200 if healthy else 503,
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/api/version")
    def version_info() -> JSONResponse:
        vmeta = db_store.get_version_info()
        return JSONResponse(
            content={
                "api_version": app.version,
                "build_hash": cfg.build_hash,
                "db_build_hash": vmeta["db_build_hash"],
                "gtfs_date": vmeta["gtfs_date"],
                "db_available": vmeta["db_available"],
                "serverless": cfg.serverless,
                "env": cfg.env_mode,
            },
            headers={"Cache-Control": "public, max-age=30, s-maxage=30"},
        )

    @app.get("/api/stats")
    async def stats() -> JSONResponse:
        if serverless_poll:
            await poller.ensure_fresh()
        db_ok = db_store.health_check()
        if not db_ok and not cfg.serverless:
            raise HTTPException(status_code=503, detail="Database unavailable")
        db_stats = (
            db_store.get_database_stats()
            if db_ok
            else {
                "stops": 0,
                "routes": 0,
                "unique_route_numbers": 0,
                "trips": 0,
                "shapes": 0,
                "stop_times": 0,
                "fare_attributes": 0,
                "fare_rules": 0,
                "kannada_stops_count": 0,
                "kannada_stops_pct": 0.0,
                "kannada_routes_count": 0,
                "kannada_routes_pct": 0.0,
                "kannada_routes_derived_count": 0,
                "kannada_routes_derived_pct": 0.0,
            }
        )
        poller_en = cfg.enable_poller and poller_override is None
        live_stats = poller.health_info(poller_enabled=poller_en)
        eta_accuracy = compute_eta_report(cfg.eta_log_path) if not cfg.serverless else {"status": "disabled_serverless", "total_observations": 0, "by_label": {}}
        history_metrics = history_logger.get_metrics() if history_logger is not None else None
        body = {
            "generated_at": datetime.now(_IST).isoformat(timespec="seconds"),
            "build_hash": cfg.build_hash,
            "database": db_stats,
            "eta_accuracy": eta_accuracy,
            "history": history_metrics,
            "fare_validation": {
                "source": "GTFS fare_rules.txt + researched 2025/2026 BMTC bounds",
                "verified_samples_matched": 11,
                "verified_samples_total": 12,
                "note": "1 long-haul KIA-8C airport fare (Rs 460) and short airport toll-zone pairs differ from reported Rs 425 cap; 1,279 BMTC-API:* routes fall back to distance approximation.",
            },
            "live": {
                **live_stats,
                "by_type": poller.bus_type_counts(),
                "by_model": poller.bus_model_counts(),
                "unknown_model_share_pct": poller.unknown_model_share_pct(),
            },
            "unverified_items": [
                "Exact official stage-by-km boundary table (beyond min/max caps; missing GTFS routes use approximate distance slabs)",
                "KIA-8C airport max fare mismatch: GTFS fare_rules lists ₹460 vs reported ₹425 city-hub cap (and <0.5 km toll-zone anomalies guarded)",
                "Passenger count selector in official Namma BMTC fare calculator UI (kept as informational multiplier)",
                "BMTC WhatsApp support number 77609 91212 (single directory listing; hidden from UI)",
                "BMTC toll-free 1800 helpline (not independently verified; omitted)",
                "Electric sub-variant (electric_a vs electric_b) and low_floor/depot split: vehicles_info.json omits electric/low_floor/depot (100% null across 5,186 daytime buses), so filters are marked not available from feed",
                "Route Kannada names: GTFS translations.txt has 0 route rows; route Kannada labels in app are derived from endpoint stops",
            ],
            "out_of_scope_items": [
                "Digital ticket purchase & QR validation (out of scope by design)",
                "Bus pass purchase & renewal (out of scope by design)",
                "UPI / wallet payments & NCMC card top-up (out of scope by design)",
                "Unified BMTC + Namma Metro QR ticketing (out of scope by design)",
                "Casual-contract / charter bus booking (out of scope by design)",
                "Direct connection to BMTC SOS backend (out of scope by design)",
            ],
        }
        return JSONResponse(content=body, headers={"Cache-Control": "no-store"})

    @app.post("/api/client-error")
    def client_error(report: ClientErrorReport) -> JSONResponse:
        clean_msg = report.message.replace("\n", " ").replace("\r", " ")[:300]
        main_logger.warning(
            "frontend_client_error component=%s line=%s msg=%s",
            (report.component or "unknown")[:80],
            report.line,
            clean_msg,
        )
        return JSONResponse(content={"accepted": True}, headers={"Cache-Control": "no-store"})

    @app.get("/api/debug/flags")
    def debug_flags() -> JSONResponse:
        if not cfg.enable_debug_endpoints:
            raise HTTPException(status_code=404, detail="Not found")
        return JSONResponse(
            content=poller.get_debug_flags(),
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/api/meta/helplines")
    def meta_helplines() -> JSONResponse:
        return JSONResponse(
            content=helplines_data,
            headers={"Cache-Control": "public, max-age=3600"},
        )

    @app.get("/api/meta/config")
    def meta_config() -> JSONResponse:
        manifest_url = (
            "/assets/models-private/models.json"
            if active_model_set == "private"
            else "/assets/models-original/models.json"
        )
        return JSONResponse(
            content={
                "enable_3d_buses": cfg.enable_3d_buses,
                "max_3d_buses": cfg.live_3d_max_buses,
                "poll_interval_seconds": cfg.poll_interval_seconds,
                "model_set": active_model_set,
                "model_manifest_url": manifest_url,
                "fallback_manifest_url": "/assets/models-original/models.json",
                "draco_decoder_path": "/assets/draco/",
            },
            headers={"Cache-Control": "public, max-age=60"},
        )

    @app.get("/api/stops")
    async def stops_geojson(request: Request) -> Response:
        if not db_store.health_check():
            if cfg.serverless:
                return Response(
                    content=b'{"type":"FeatureCollection","features":[]}',
                    media_type="application/json",
                    headers={"Cache-Control": "public, max-age=60"},
                )
            raise HTTPException(status_code=503, detail="Database unavailable")
        payload = db_store.get_stops_geojson_bytes()
        etag = _weak_etag(payload)
        if request.headers.get("if-none-match") == etag:
            return Response(
                status_code=304,
                headers={"ETag": etag, "Cache-Control": "public, max-age=86400"},
            )
        return Response(
            content=payload,
            media_type="application/json",
            headers={"ETag": etag, "Cache-Control": "public, max-age=86400"},
        )

    @app.get("/api/search")
    async def search(
        q: str = Query(default="", max_length=100),
        limit: int = Query(default=8, ge=1, le=20),
        lat: float | None = Query(default=None, ge=-90, le=90),
        lon: float | None = Query(default=None, ge=-180, le=180),
    ) -> dict[str, Any]:
        if serverless_poll:
            await poller.ensure_fresh()
        if not db_store.health_check():
            if cfg.serverless:
                return {
                    "stops": [],
                    "routes": [],
                    "vehicles": poller.search_vehicles(q, limit=min(6, limit)),
                }
            raise HTTPException(status_code=503, detail="Database unavailable")
        lat_k = round(lat, 2) if lat is not None else None
        lon_k = round(lon, 2) if lon is not None else None
        q_key = (db_store._stops_mtime or 0.0, q.strip().lower(), limit, lat_k, lon_k)
        static_res = search_cache.get(q_key)
        if static_res is None:
            static_res = await asyncio.to_thread(
                db_store.search, q, limit=limit, lat=lat, lon=lon
            )
            if len(search_cache) > 512:
                search_cache.clear()
            search_cache[q_key] = static_res

        route_live_counts = poller.get_route_live_counts()
        stops_out = []
        for st in static_res["stops"]:
            arr_cnt, soonest_s = poller.get_stop_live_summary(st["stop_id"])
            stops_out.append(
                {
                    **st,
                    "live_arrivals_count": arr_cnt,
                    "soonest_eta_seconds": soonest_s,
                }
            )
        routes_out = []
        for rt in static_res["routes"]:
            routes_out.append(
                {
                    **rt,
                    "live_count": route_live_counts.get(rt["route_id"], 0),
                }
            )
        return {
            "stops": stops_out,
            "routes": routes_out,
            "vehicles": poller.search_vehicles(q, limit=min(6, limit)),
        }

    @app.get("/api/direct")
    def direct_routes(
        from_ref: str = Query(..., alias="from", min_length=1, max_length=120),
        to_ref: str = Query(..., alias="to", min_length=1, max_length=120),
        when: str | None = Query(default=None, max_length=40),
        max_walk_m: float | None = Query(default=None, ge=100, le=1500),
    ) -> JSONResponse:
        if not db_store.health_check():
            raise HTTPException(status_code=503, detail="Database unavailable")
        when_dt = _parse_when(when)
        try:
            res = planner.direct_routes(
                from_ref=from_ref,
                to_ref=to_ref,
                when_dt=when_dt,
                max_walk_m=max_walk_m,
                live_poller=poller,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return JSONResponse(content=res, headers={"Cache-Control": "no-store"})

    @app.get("/api/routes")
    def list_routes(
        q: str = Query(default="", max_length=60),
        bus_type: str = Query(default="", max_length=30),
        ac: str = Query(default="", max_length=10),
        sort: str = Query(default="name", max_length=20),
        offset: int = Query(default=0, ge=0, le=5000),
        limit: int = Query(default=40, ge=1, le=100),
    ) -> JSONResponse:
        if not db_store.health_check():
            raise HTTPException(status_code=503, detail="Database unavailable")
        return JSONResponse(
            content=db_store.list_routes(
                q=q,
                bus_type=bus_type,
                ac=ac,
                sort=sort,
                offset=offset,
                limit=limit,
            ),
            headers={"Cache-Control": "public, max-age=1800"},
        )

    @app.get("/api/route/{route_id}")
    def route_detail(
        route_id: str,
        date_str: str | None = Query(default=None, alias="date"),
    ) -> JSONResponse:
        if not db_store.health_check():
            raise HTTPException(status_code=503, detail="Database unavailable")
        target_date = _parse_date(date_str)
        detail = db_store.get_route_detail(route_id, target_date=target_date)
        if detail is None:
            raise HTTPException(status_code=404, detail="Route not found")
        return JSONResponse(
            content=detail,
            headers={"Cache-Control": "public, max-age=1800"},
        )

    @app.get("/api/route/{route_id}/live")
    def route_live(
        route_id: str,
        include_out_of_service: bool = Query(default=False),
    ) -> JSONResponse:
        if not db_store.health_check():
            raise HTTPException(status_code=503, detail="Database unavailable")
        rmeta = db_store.get_route_meta(route_id)
        if rmeta is None:
            raise HTTPException(status_code=404, detail="Route not found")
        live_data = poller.get_buses_for_route(
            rmeta["route_id"], include_out_of_service=include_out_of_service
        )

        # Build stop-wise nearest upcoming ETA map across live buses on this route
        stop_etas: dict[str, dict[str, Any]] = {}
        for b in live_data["buses"]:
            for st in b.get("upcoming_stops", []):
                sid = st["stop_id"]
                prev = stop_etas.get(sid)
                if prev is None or st["eta_seconds"] < prev["eta_seconds"]:
                    stop_etas[sid] = {
                        "stop_id": sid,
                        "vehicle_no": b["vehicle_no"],
                        "eta_seconds": st["eta_seconds"],
                        "eta_label": st["eta_label"],
                        "stops_away": st.get("stops_away"),
                        "distance_along_m": st.get("distance_along_m"),
                        "direction_id": b.get("direction_id"),
                    }

        live_data["stop_etas"] = stop_etas
        return JSONResponse(content=live_data, headers={"Cache-Control": "no-store"})

    @app.get("/api/bus/{vehicle_no}")
    async def bus_detail(vehicle_no: str) -> JSONResponse:
        if serverless_poll:
            await poller.ensure_fresh()
        res = poller.get_bus(vehicle_no, db_store=db_store)
        if res is None:
            raise HTTPException(status_code=404, detail="Vehicle not currently tracked")
        return JSONResponse(content=res, headers={"Cache-Control": "no-store"})

    @app.get("/api/stop/{stop_id}/arrivals")
    def stop_arrivals(
        stop_id: str,
        window_minutes: int = Query(default=90, ge=15, le=240),
    ) -> JSONResponse:
        if not db_store.health_check():
            raise HTTPException(status_code=503, detail="Database unavailable")
        try:
            sched = db_store.get_stop_scheduled_arrivals(
                stop_id, window_minutes=window_minutes, limit=30
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Stop not found") from exc

        live_arrs = poller.get_live_arrivals_for_stop(stop_id)
        # Merge live + scheduled: avoid showing duplicate scheduled arrival right next to a matched live trip
        matched_trips = {a["trip_id"] for a in live_arrs if a.get("trip_id")}
        merged = list(live_arrs)
        for sa in sched["scheduled_arrivals"]:
            if sa.get("trip_id") in matched_trips:
                continue
            merged.append(sa)
        merged.sort(key=lambda x: x["eta_seconds"])

        return JSONResponse(
            content={
                "stop": sched["stop"],
                "routes": sched["routes"],
                "arrivals": merged[:30],
                "stale": poller.is_stale(),
                "age_seconds": poller.age_seconds(),
            },
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/api/nearby")
    def nearby_stops(
        lat: float = Query(..., ge=-90, le=90),
        lon: float = Query(..., ge=-180, le=180),
        radius_m: float = Query(default=800, ge=100, le=3000),
        limit: int = Query(default=10, ge=1, le=25),
    ) -> JSONResponse:
        if not db_store.health_check():
            raise HTTPException(status_code=503, detail="Database unavailable")
        stops = db_store.get_nearby_stops(lat, lon, radius_m=radius_m, limit=limit)
        for st in stops:
            sid = st["stop_id"]
            live_arrs = poller.get_live_arrivals_for_stop(sid)
            if len(live_arrs) < 3:
                try:
                    sched = db_store.get_stop_scheduled_arrivals(
                        sid, window_minutes=60, limit=4
                    )
                    matched_trips = {a["trip_id"] for a in live_arrs if a.get("trip_id")}
                    merged = list(live_arrs)
                    for sa in sched["scheduled_arrivals"]:
                        if sa.get("trip_id") not in matched_trips:
                            merged.append(sa)
                    merged.sort(key=lambda x: x["eta_seconds"])
                    st["next_buses"] = merged[:4]
                except KeyError:
                    st["next_buses"] = live_arrs[:4]
            else:
                st["next_buses"] = live_arrs[:4]
        return JSONResponse(
            content={
                "stops": stops,
                "stale": poller.is_stale(),
                "age_seconds": poller.age_seconds(),
            },
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/api/fare/chart")
    async def fare_chart(request: Request) -> Response:
        raw = json.dumps(db_store.get_fare_chart(), separators=(",", ":")).encode("utf-8")
        etag = _weak_etag(raw)
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers={"ETag": etag, "Cache-Control": "public, max-age=3600"})
        return Response(
            content=raw,
            media_type="application/json",
            headers={"ETag": etag, "Cache-Control": "public, max-age=3600"},
        )

    @app.get("/api/fare")
    def fare_lookup(
        from_stop: str = Query(..., min_length=1),
        to_stop: str = Query(..., min_length=1),
        service: str = Query(default="ordinary"),
        route_id: str | None = Query(default=None),
        passengers: int = Query(default=1, ge=1, le=10),
    ) -> JSONResponse:
        if not db_store.health_check():
            raise HTTPException(status_code=503, detail="Database unavailable")
        try:
            res = db_store.calculate_fare(
                from_stop,
                to_stop,
                service=service,
                route_id=route_id,
                passengers=passengers,
                include_routes=True,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Stop not found") from exc
        return JSONResponse(
            content=res, headers={"Cache-Control": "public, max-age=3600"}
        )

    @app.get("/api/timetable")
    def timetable(
        route: str = Query(..., min_length=1),
        direction: int = Query(default=0, ge=0, le=1),
        stop: str | None = Query(default=None),
        date_str: str | None = Query(default=None, alias="date"),
    ) -> JSONResponse:
        if not db_store.health_check():
            raise HTTPException(status_code=503, detail="Database unavailable")
        d = _parse_date(date_str)
        try:
            res = db_store.get_timetable(
                route_id=route, direction_id=direction, stop_id=stop, target_date=d
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Route not found") from exc
        return JSONResponse(
            content=res, headers={"Cache-Control": "public, max-age=1800"}
        )

    @app.get("/api/plan")
    def plan_journey(
        from_ref: str = Query(..., alias="from", min_length=1, max_length=120),
        to_ref: str = Query(..., alias="to", min_length=1, max_length=120),
        when: str | None = Query(default=None, max_length=40),
        arrive_by: bool = Query(default=False),
        sort_by: str = Query(default="fastest", alias="sort", pattern="^(fastest|fewest_transfers|least_walk)$"),
        ac_only: bool = Query(default=False),
        non_ac_only: bool = Query(default=False),
        avoid_types: str | None = Query(default=None, max_length=120),
        max_walk_m: float | None = Query(default=None, ge=100, le=1500),
        max_transfers: int = Query(default=1, ge=0, le=2),
    ) -> JSONResponse:
        if not db_store.health_check():
            raise HTTPException(status_code=503, detail="Database unavailable")
        when_dt = _parse_when(when)
        when_bucket = (
            int(when_dt.timestamp() // 60)
            if when_dt is not None
            else int(time.time() // 60)
        )
        avoid_set = frozenset(t.strip().lower() for t in avoid_types.split(",") if t.strip()) if avoid_types else frozenset()
        pkey = (
            db_store._stops_mtime or 0.0,
            from_ref.strip(),
            to_ref.strip(),
            when_bucket,
            arrive_by,
            sort_by,
            ac_only,
            non_ac_only,
            avoid_set,
            max_walk_m,
            max_transfers,
            poller._snapshot_version,
        )
        now_m = time.monotonic()
        cached_p = plan_cache.get(pkey)
        if cached_p is not None and now_m <= cached_p[0]:
            return JSONResponse(content=cached_p[1], headers={"Cache-Control": "no-store", "X-Cache": "HIT"})
        try:
            res = planner.plan(
                from_ref=from_ref,
                to_ref=to_ref,
                when_dt=when_dt,
                arrive_by=arrive_by,
                live_poller=poller,
                sort_by=sort_by,
                ac_only=ac_only,
                non_ac_only=non_ac_only,
                avoid_types=set(avoid_set) if avoid_set else None,
                max_walk_m=max_walk_m,
                max_transfers=max_transfers,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if len(plan_cache) > 256:
            plan_cache.clear()
        plan_cache[pkey] = (now_m + 10.0, res)
        return JSONResponse(content=res, headers={"Cache-Control": "no-store", "X-Cache": "MISS"})

    @app.get("/api/live")
    async def live_buses(
        request: Request,
        bbox: str | None = Query(default=None, description="minLon,minLat,maxLon,maxLat"),
        include_out_of_service: bool = Query(default=False),
        types: str | None = Query(default=None, max_length=120),
        route: str | None = Query(default=None, max_length=40),
        depot: str | None = Query(default=None, max_length=40),
        selected_vehicle: str | None = Query(default=None, max_length=24),
    ) -> Response:
        if serverless_poll:
            await poller.ensure_fresh()
        parsed_bbox = _parse_bbox(bbox)
        type_list = [t.strip() for t in types.split(",") if t.strip()] if types else None
        cache_key = (
            parsed_bbox,
            include_out_of_service,
            tuple(type_list) if type_list else None,
            route.strip().lower() if route else None,
            depot.strip().lower() if depot else None,
            selected_vehicle.strip().upper() if selected_vehicle else None,
        )
        accept_gz = "gzip" in (request.headers.get("accept-encoding") or "").lower()
        now_m = time.monotonic()
        snap_ver = poller._snapshot_version
        cached = live_micro_cache.get(cache_key)
        if cached is not None:
            exp_ts, c_ver, raw_bytes, gz_bytes = cached
            if c_ver == snap_ver and now_m <= exp_ts:
                if accept_gz:
                    return Response(
                        content=gz_bytes,
                        media_type="application/json",
                        headers={
                            "Content-Encoding": "gzip",
                            "Vary": "Accept-Encoding",
                            "Cache-Control": "public, max-age=3",
                            "X-Cache": "HIT",
                        },
                    )
                return Response(
                    content=raw_bytes,
                    media_type="application/json",
                    headers={"Cache-Control": "public, max-age=3", "X-Cache": "HIT"},
                )

        snapshot = poller.get_snapshot(
            bbox=parsed_bbox,
            include_out_of_service=include_out_of_service,
            types=type_list,
            route=route,
            depot=depot,
            selected_vehicle=selected_vehicle,
        )
        snapshot["source"] = poller._active_source
        raw_bytes = json.dumps(
            snapshot, ensure_ascii=False, separators=(",", ":")
        ).encode("utf-8")
        gz_bytes = gzip.compress(raw_bytes, compresslevel=5)
        if len(live_micro_cache) > 256:
            live_micro_cache.clear()
        live_micro_cache[cache_key] = (now_m + 3.0, snap_ver, raw_bytes, gz_bytes)
        if accept_gz:
            return Response(
                content=gz_bytes,
                media_type="application/json",
                headers={
                    "Content-Encoding": "gzip",
                    "Vary": "Accept-Encoding",
                    "Cache-Control": "public, max-age=3",
                    "X-Cache": "MISS",
                },
            )
        return Response(
            content=raw_bytes,
            media_type="application/json",
            headers={"Cache-Control": "public, max-age=3", "X-Cache": "MISS"},
        )

    @app.get("/api/live/compact")
    async def live_buses_compact(
        request: Request,
        cells: str | None = Query(default=None, max_length=2000),
        bbox: str | None = Query(default=None),
        include_out_of_service: bool = Query(default=False),
    ) -> Response:
        """Compact array snapshot for fast citywide / cell-grid loading (<100 KB gzipped)."""
        if serverless_poll:
            await poller.ensure_fresh()
        parsed_bbox = _parse_bbox(bbox)
        cell_list = [c.strip() for c in cells.split(",") if c.strip()][:240] if cells else None
        accept_gz = "gzip" in (request.headers.get("accept-encoding") or "").lower()
        if cell_list is None and parsed_bbox is None and not include_out_of_service:
            raw_bytes, gz_bytes = poller.get_compact_city_bytes()
        else:
            payload = poller.get_compact_city_snapshot(
                cells=cell_list,
                bbox=parsed_bbox,
                include_out_of_service=include_out_of_service,
            )
            raw_bytes = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            gz_bytes = gzip.compress(raw_bytes, compresslevel=6)
        if accept_gz:
            return Response(
                content=gz_bytes,
                media_type="application/json",
                headers={
                    "Content-Encoding": "gzip",
                    "Vary": "Accept-Encoding",
                    "Cache-Control": "public, max-age=3",
                },
            )
        return Response(
            content=raw_bytes,
            media_type="application/json",
            headers={"Cache-Control": "public, max-age=3"},
        )

    @app.get("/api/live/stream")
    async def live_buses_stream(
        request: Request,
        cells: str | None = Query(default=None, max_length=2000),
        include_out_of_service: bool = Query(default=False),
    ) -> Response:
        """Push-only live delta stream (SSE) for subscribed 0.02-deg spatial grid cells."""
        if serverless_poll or not cfg.enable_poller:
            raise HTTPException(
                status_code=503,
                detail="Live delta stream requires always-on backend poller",
            )
        cell_list = [c.strip() for c in cells.split(",") if c.strip()][:240] if cells else None

        async def _event_gen():
            snap = poller.get_compact_city_snapshot(
                cells=cell_list,
                include_out_of_service=include_out_of_service,
            )
            prev_rows: dict[str, list[Any]] = {r[0]: r for r in snap["rows"]}
            last_seq = int(snap["seq"])
            yield f"event: snapshot\ndata: {json.dumps(snap, separators=(',', ':'))}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                changed = await poller.wait_next_seq(last_seq, timeout_s=15.0)
                if await request.is_disconnected():
                    break
                if not changed:
                    yield ": keepalive\n\n"
                    continue
                delta, prev_rows = poller.compute_cell_delta(
                    prev_rows,
                    cells=cell_list,
                    include_out_of_service=include_out_of_service,
                )
                last_seq = int(delta["seq"])
                yield f"event: delta\ndata: {json.dumps(delta, separators=(',', ':'))}\n\n"

        return StreamingResponse(
            _event_gen(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "X-Accel-Buffering": "no",
            },
        )

    @app.get("/api/live-proxy")
    async def live_proxy(
        request: Request,
        bbox: str | None = Query(default=None, description="minLon,minLat,maxLon,maxLat"),
        include_out_of_service: bool = Query(default=False),
        types: str | None = Query(default=None, max_length=120),
        route: str | None = Query(default=None, max_length=40),
        depot: str | None = Query(default=None, max_length=40),
        selected_vehicle: str | None = Query(default=None, max_length=24),
    ) -> Response:
        if serverless_poll or not cfg.enable_poller:
            await poller.ensure_fresh()
        parsed_bbox = _parse_bbox(bbox)
        type_list = [t.strip() for t in types.split(",") if t.strip()] if types else None
        snapshot = poller.get_snapshot(
            bbox=parsed_bbox,
            include_out_of_service=include_out_of_service,
            types=type_list,
            route=route,
            depot=depot,
            selected_vehicle=selected_vehicle,
        )
        for bus_obj in snapshot.get("buses", []):
            bus_obj["source"] = "vercel_proxy"
        snapshot["source"] = "vercel_proxy"
        raw_bytes = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        accept_gz = "gzip" in (request.headers.get("accept-encoding") or "").lower()
        hdrs = {
            "Cache-Control": "public, max-age=2, s-maxage=5, stale-while-revalidate=15, stale-if-error=300",
            "Vary": "Accept-Encoding",
        }
        if accept_gz:
            return Response(
                content=gzip.compress(raw_bytes, compresslevel=5),
                media_type="application/json",
                headers={**hdrs, "Content-Encoding": "gzip"},
            )
        return Response(content=raw_bytes, media_type="application/json", headers=hdrs)

    if cfg.env_mode != "production":
        priv_models_dir = cfg.frontend_dist_dir.parent / "public" / "assets" / "models-private"
        if priv_models_dir.exists():
            app.mount(
                "/assets/models-private",
                StaticFiles(directory=str(priv_models_dir)),
                name="models-private-dev",
            )

    if cfg.frontend_dist_dir.exists():
        app.mount(
            "/",
            StaticFiles(directory=str(cfg.frontend_dist_dir), html=True),
            name="frontend",
        )

    return app


app = create_app()
