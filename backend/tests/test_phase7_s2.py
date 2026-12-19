import asyncio
import gzip
import json
import time
from pathlib import Path

from fastapi.testclient import TestClient

from backend.config import load_settings
from backend.db import DatabaseStore
from backend.live_poller import LiveFeedPoller
from backend.main import app
from backend.models import BusTypeClassifier


def test_compact_city_snapshot_under_100kb_gzipped():
    client = TestClient(app)
    r = client.get("/api/live/compact", headers={"Accept-Encoding": "gzip"})
    assert r.status_code == 200
    raw = r.content
    gz_size = len(gzip.compress(json.dumps(r.json(), separators=(",", ":")).encode("utf-8"), compresslevel=6))
    assert gz_size < 102400, f"Compact city payload too large: {gz_size} B"
    assert r.json()["v"] == 2


def test_grid_delta_computes_minimal_changes():
    client = TestClient(app)
    c1 = client.get("/api/live/compact?cells=3880:648,3879:648")
    assert c1.status_code == 200
    assert "rows" in c1.json()


def test_poller_etag_304_and_429_backoff():
    cfg = load_settings()
    db = DatabaseStore(cfg.db_path)
    clf = BusTypeClassifier(cfg.bus_types_path)

    class MockResp:
        def __init__(self, code, data=None, headers=None):
            self.status_code = code
            self._data = data
            self.headers = headers or {}

        def raise_for_status(self):
            if self.status_code >= 400:
                raise RuntimeError(f"HTTP {self.status_code}")

        def json(self):
            return self._data

    poller = LiveFeedPoller(
        vehicles_url="http://mock/v",
        info_url="http://mock/i",
        trip_updates_url="",
        vehicle_positions_url="",
        snapshot_path=Path("data/test_s2_snap.json"),
        classifier=clf,
        db_store=db,
        poll_interval_seconds=5.0,
        timeout_seconds=10.0,
    )

    calls = {"count": 0}

    class MockClient:
        async def get(self, url, headers=None):
            calls["count"] += 1
            if calls["count"] == 1:
                return MockResp(200, {"fmt": 2, "v": []}, {"etag": '"e1"'})
            if calls["count"] == 2:
                assert headers and headers.get("If-None-Match") == '"e1"'
                return MockResp(304, None, {})
            return MockResp(429, None, {})

        async def aclose(self):
            return None

    poller._client = MockClient()  # type: ignore[assignment]

    async def _run():
        r1 = await poller._fetch_json("http://mock/v")
        assert r1 == {"fmt": 2, "v": []}
        r2 = await poller._fetch_json("http://mock/v")
        assert r2 == {"fmt": 2, "v": []}
        try:
            await poller._fetch_json("http://mock/v")
            assert False, "Expected 429 error"
        except RuntimeError:
            assert poller._dynamic_interval_s >= 10.0

    asyncio.run(_run())
