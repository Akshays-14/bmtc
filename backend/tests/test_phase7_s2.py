import asyncio
from pathlib import Path

from fastapi.testclient import TestClient

from backend.config import load_settings
from backend.db import DatabaseStore
from backend.live_poller import LiveFeedPoller
from backend.main import app
from backend.models import BusTypeClassifier


def test_live_cdn_cache_headers_and_gzip():
    client = TestClient(app)
    r = client.get("/api/live?bbox=77.55,12.95,77.62,13.00", headers={"Accept-Encoding": "gzip"})
    assert r.status_code == 200
    cc = r.headers.get("cache-control", "")
    assert "s-maxage=10" in cc
    assert "stale-while-revalidate=30" in cc
    assert "stale-if-error=300" in cc


def test_poller_etag_304_and_429_backoff(tmp_path: Path):
    cfg = load_settings()
    clf = BusTypeClassifier(cfg.bus_types_path)
    db = DatabaseStore(tmp_path / "missing.db")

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
        snapshot_path=tmp_path / "test_s2_snap.json",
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
