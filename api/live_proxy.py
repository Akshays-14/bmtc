"""Lightweight Vercel Serverless proxy for reclaim.city live feeds (with CDN cache)."""

from __future__ import annotations

import asyncio
import gzip
import json
import os
import sys
import time
from pathlib import Path

import httpx
from fastapi import FastAPI, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware

_ROOT = Path(__file__).resolve().parent.parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from backend.config import load_settings  # noqa: E402
from backend.models import BusModelResolver, BusTypeClassifier, RouteKeyResolver  # noqa: E402
from backend.live_poller import parse_live_snapshot  # noqa: E402
from backend.db import DatabaseStore  # noqa: E402

_CFG = load_settings()
_CLASSIFIER = BusTypeClassifier(_CFG.bus_types_path)
_MODEL_RESOLVER = BusModelResolver(_CFG.bus_models_path)
_ROUTE_RESOLVER = RouteKeyResolver(_CFG.routes_lookup_path)
_DB_EMPTY = DatabaseStore(Path("/nonexistent/bmtc.db"))
_CACHE_LOCK = asyncio.Lock()
_CACHED_BUSES: list[dict] = []
_CACHED_EPOCH: float = 0.0
_FILTER_COUNTS_CACHE: dict[str, int] = {}

app = FastAPI(title="BMTC Live Proxy", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET"],
    allow_headers=["*"],
)


async def _refresh_if_needed() -> tuple[list[dict], bool, float | None]:
    global _CACHED_BUSES, _CACHED_EPOCH, _FILTER_COUNTS_CACHE
    if os.getenv("DISABLE_RECLAIM_UPSTREAM", "0").strip().lower() in ("1", "true", "yes"):
        return [], True, None
    now = time.time()
    if _CACHED_BUSES and (now - _CACHED_EPOCH) < 5.0:
        return _CACHED_BUSES, False, round(now - _CACHED_EPOCH, 1)

    async with _CACHE_LOCK:
        now = time.time()
        if _CACHED_BUSES and (now - _CACHED_EPOCH) < 5.0:
            return _CACHED_BUSES, False, round(now - _CACHED_EPOCH, 1)
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(6.5),
                headers={"User-Agent": "bmtc-live-vercel-proxy/1.0"},
                follow_redirects=True,
            ) as client:
                v_resp, i_resp = await asyncio.gather(
                    client.get(_CFG.live_vehicles_url),
                    client.get(_CFG.live_info_url),
                    return_exceptions=True,
                )
            if isinstance(v_resp, Exception):
                raise v_resp
            v_resp.raise_for_status()
            v_json = v_resp.json()
            i_json = None
            if not isinstance(i_resp, Exception) and i_resp.status_code == 200:
                i_json = i_resp.json()

            buses, _meta = parse_live_snapshot(
                v_json,
                i_json,
                None,
                _CLASSIFIER,
                _DB_EMPTY,
                now_epoch=now,
                model_resolver=_MODEL_RESOLVER,
                route_resolver=_ROUTE_RESOLVER,
            )
            serialized = []
            counts: dict[str, int] = {"in_service": 0, "ac": 0, "non_ac": 0}
            for b in buses:
                d = b.model_dump(mode="json")
                d["source"] = "vercel_proxy"
                serialized.append(d)
                if d.get("in_service", True):
                    counts["in_service"] += 1
                bt = d.get("bus_type", "unknown")
                counts[bt] = counts.get(bt, 0) + 1
                if bt in ("ac_volvo", "vajra", "vayu_vajra") or "ac" in (d.get("tags") or []):
                    counts["ac"] += 1
                else:
                    counts["non_ac"] += 1

            _CACHED_BUSES = serialized
            _CACHED_EPOCH = now
            _FILTER_COUNTS_CACHE = counts
            return _CACHED_BUSES, False, 0.0
        except Exception:
            if _CACHED_BUSES:
                return _CACHED_BUSES, True, round(max(0.0, time.time() - _CACHED_EPOCH), 1)
            return [], True, None


@app.get("/api/live-proxy")
async def get_live_proxy(
    request: Request,
    bbox: str | None = Query(default=None),
    include_out_of_service: bool = Query(default=False),
    types: str | None = Query(default=None, max_length=120),
    route: str | None = Query(default=None, max_length=40),
) -> Response:
    buses, stale, age_s = await _refresh_if_needed()
    parsed = None
    if bbox:
        parts = [p.strip() for p in bbox.split(",")]
        if len(parts) == 4:
            try:
                parsed = tuple(float(x) for x in parts)
            except ValueError:
                parsed = None

    type_set = {t.strip() for t in types.split(",") if t.strip()} if types else set()
    rt_q = route.strip().lower() if route else ""

    out = []
    for b in buses:
        if not include_out_of_service and not b.get("in_service", True):
            continue
        if parsed is not None:
            lon, lat = b["lon"], b["lat"]
            if not (parsed[0] <= lon <= parsed[2] and parsed[1] <= lat <= parsed[3]):
                continue
        if rt_q and rt_q not in (b.get("route_no") or "").lower():
            continue
        if type_set:
            bt = b.get("bus_type", "unknown")
            tags = b.get("tags") or []
            is_ac = bt in ("ac_volvo", "vajra", "vayu_vajra") or "ac" in tags
            hit = any(
                (tok == "ac" and is_ac)
                or (tok == "non_ac" and not is_ac)
                or (tok == "low_floor" and (bt == "low_floor" or "low_floor" in tags))
                or (tok == bt)
                for tok in type_set
            )
            if not hit:
                continue
        out.append(b)

    paused = os.getenv("DISABLE_RECLAIM_UPSTREAM", "0").strip().lower() in ("1", "true", "yes")
    payload = {
        "buses": [] if paused else out,
        "count": 0 if paused else len(out),
        "total_count": 0 if paused else len(buses),
        "in_service_count": 0 if paused else _FILTER_COUNTS_CACHE.get("in_service", 0),
        "filter_counts": {} if paused else _FILTER_COUNTS_CACHE,
        "depots": [],
        "paused": paused,
        "stale": True if paused else stale,
        "age_seconds": age_s,
        "updated_at": None,
        "source": "paused" if paused else "vercel_proxy",
        "credit": "reclaim.city",
    }
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    hdrs = {
        "Cache-Control": "public, max-age=2, s-maxage=5, stale-while-revalidate=15, stale-if-error=300",
        "Vary": "Accept-Encoding",
    }
    if "gzip" in (request.headers.get("accept-encoding") or "").lower():
        return Response(
            content=gzip.compress(raw, compresslevel=5),
            media_type="application/json",
            headers={**hdrs, "Content-Encoding": "gzip"},
        )
    return Response(content=raw, media_type="application/json", headers=hdrs)
