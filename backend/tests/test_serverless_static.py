"""Serverless StaticDataStore tests (NO data/bmtc.db required)."""

from __future__ import annotations

import time
from pathlib import Path

from fastapi.testclient import TestClient

from backend.config import ROOT_DIR, Settings
from backend.live_poller import LiveFeedPoller
from backend.main import create_app
from backend.models import BusTypeClassifier, RouteKeyResolver
from backend.static_store import StaticDataStore

API_DATA_DIR = ROOT_DIR / "api" / "_data"
SHARED = ROOT_DIR / "shared"
DOCS = ROOT_DIR / "docs"


def test_serverless_static_store_end_to_end(tmp_path: Path) -> None:
    assert (API_DATA_DIR / "core.bin.zlib").exists()
    cfg = Settings(
        db_path=tmp_path / "does_not_exist" / "bmtc.db",
        gtfs_dir=tmp_path / "gtfs",
        snapshot_path=tmp_path / "live_snapshot.json",
        eta_log_path=tmp_path / "eta.db",
        bus_types_path=SHARED / "bus_types.json",
        helplines_path=SHARED / "helplines.json",
        fares_fallback_path=SHARED / "fares_fallback.json",
        frontend_dist_dir=tmp_path / "dist_missing",
        live_vehicles_url="http://invalid.local/vehicles.json",
        live_info_url="http://invalid.local/info.json",
        live_trip_updates_url="http://invalid.local/tu.json",
        poll_interval_seconds=10.0,
        upstream_timeout_seconds=2.0,
        cors_origins=("*",),
        enable_poller=False,
        enable_debug_endpoints=False,
        live_stale_fix_seconds=180,
        live_hide_fix_seconds=900,
        live_max_jump_mps=40.0,
        live_min_jitter_m=8.0,
        planner_max_walk_m=600.0,
        planner_max_transfer_wait_s=1800,
        planner_timeout_s=1.2,
        holidays=frozenset(),
        env_mode="production",
        serverless=True,
        bus_models_path=SHARED / "bus_models.json",
        aliases_path=DOCS / "aliases.json",
        routes_lookup_path=SHARED / "routes_lookup.json.gz",
        api_data_dir=API_DATA_DIR,
    )

    store = StaticDataStore(
        API_DATA_DIR,
        fares_fallback_path=cfg.fares_fallback_path,
        aliases_path=cfg.aliases_path,
    )
    now_ep = int(time.time())

    async def mock_fetch(url: str, _timeout: float = 2.0):
        if "vehicles.json" in url:
            return {
                "fmt": 2,
                "t": now_ep,
                "v": [["KA57F6436", "BMTC:2a862777137d", 13.098, 77.596, 180.0, now_ep, "h", []]],
            }
        return {}

    poller = LiveFeedPoller(
        vehicles_url="http://mock/vehicles.json",
        info_url="http://mock/vehicles_info.json",
        snapshot_path=cfg.snapshot_path,
        poll_interval_seconds=10.0,
        timeout_seconds=2.0,
        classifier=BusTypeClassifier(cfg.bus_types_path),
        db_store=store,
        route_resolver=RouteKeyResolver(cfg.routes_lookup_path),
        source_min_healthy_buses=1,
        fetcher=mock_fetch,
    )
    import asyncio
    assert asyncio.run(poller.ensure_fresh()) is True

    app = create_app(cfg, poller_override=poller)
    with TestClient(app) as client:
        h = client.get("/api/health")
        assert h.status_code == 200
        assert h.json()["db"] == "static_bundle"

        v = client.get("/api/version")
        assert v.status_code == 200
        assert v.json()["db_available"] is True

        sr = client.get("/api/search", params={"q": "Kempegowda"})
        assert sr.status_code == 200
        assert len(sr.json()["stops"]) >= 1
        assert len(sr.json()["routes"]) >= 1

        rt = client.get("/api/route/BMTC:2a862777137d")
        assert rt.status_code == 200
        assert rt.json()["route_short_name"] == "280-F"
        assert "public" in rt.headers.get("cache-control", "")

        tt = client.get("/api/timetable", params={"route": "BMTC:2a862777137d", "direction": 0})
        assert tt.status_code == 200
        assert len(tt.json()["departures"]) >= 1

        lv = client.get("/api/live", params={"bbox": "77.3,12.7,77.9,13.3"})
        assert lv.status_code == 200
        bus = lv.json()["buses"][0]
        assert bus["route_no"] == "280-F"
        assert "s-maxage=10" in lv.headers.get("cache-control", "")

        # Resolve 2 real stops and verify plan + fare
        s_maj = client.get("/api/search", params={"q": "Kempegowda Bus Station"}).json()["stops"][0]["stop_id"]
        s_wf = client.get("/api/search", params={"q": "Kadugodi"}).json()["stops"][0]["stop_id"]

        pl = client.get("/api/plan", params={"from": s_maj, "to": s_wf, "when": "09:00"})
        assert pl.status_code == 200
        assert len(pl.json()["options"]) >= 1

        fr = client.get("/api/fare", params={"from_stop": s_maj, "to_stop": s_wf})
        assert fr.status_code == 200
        assert fr.json()["price"] > 0
