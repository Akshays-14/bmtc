"""Part 1 (6C) tests: RouteKeyResolver, zero raw-ID leaks across all APIs, /api/version, and /api/live-proxy."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.config import load_settings
from backend.db import DatabaseStore
from backend.main import create_app
from backend.models import BusType, RouteKeyResolver, looks_like_raw_id

RAW_ID_RE = re.compile(
    r"^(?:BMTC:[0-9a-fA-F]{6,}(?:~\d+)?|c:|[A-Za-z][A-Za-z0-9_-]*:[0-9a-fA-F]{8,}|B\d{3,}|[0-9a-fA-F]{12,})$"
)
SAFE_INTERNAL_KEYS = {
    "stop_id",
    "route_id",
    "trip_id",
    "shape_id",
    "db_build_hash",
    "model_id",
    "vehicle_no",
    "id",
    "board_stop_id",
    "alight_stop_id",
    "from_stop_id",
    "to_stop_id",
    "next_stop_id",
}


def scan_payload_for_id_leaks(obj: object, path: str = "") -> list[str]:
    leaks: list[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in SAFE_INTERNAL_KEYS:
                continue
            leaks.extend(scan_payload_for_id_leaks(v, f"{path}.{k}" if path else k))
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            leaks.extend(scan_payload_for_id_leaks(item, f"{path}[{idx}]"))
    elif isinstance(obj, str):
        s = obj.strip()
        if s and (RAW_ID_RE.match(s) or looks_like_raw_id(s)):
            leaks.append(f"{path}={s}")
    return leaks


def test_route_key_resolver_handles_all_formats(tmp_path: Path):
    lookup_file = tmp_path / "routes_lookup.json"
    lookup_file.write_text(
        json.dumps({"BMTC:9d8974baddfc": ["335-E", "Kempegowda Bus Station - Kadugodi"]}),
        encoding="utf-8",
    )
    resolver = RouteKeyResolver(lookup_file)

    # 1. BMTC:<12hex>~n strips suffix and resolves
    r1, lname1, _c1, vdir1 = resolver.resolve(
        working_id="BMTC:9d8974baddfc~2",
        route_hint=None,
        bus_type=BusType.ORDINARY,
    )
    assert r1 == "335-E"
    assert vdir1 == 2
    assert "Kadugodi" in (lname1 or "")

    # 2. c:<text> strips c:
    r2, _l2, _c2, _vd2 = resolver.resolve(
        working_id="c:VV-EXP KNP-1",
        route_hint=None,
        bus_type=BusType.VAYU_VAJRA,
    )
    assert r2 == "VV-EXP KNP-1"

    # 3. B<digits> maps to descriptive service name, never raw ID
    r3, _l3, _c3, _vd3 = resolver.resolve(
        working_id="B18205",
        route_hint=None,
        bus_type=BusType.FEEDER,
        flags="F",
    )
    assert r3 == "Feeder run"
    assert not looks_like_raw_id(r3)

    r4, _l4, _c4, _vd4 = resolver.resolve(
        working_id="B99999",
        route_hint=None,
        bus_type=BusType.ORDINARY,
    )
    assert r4 == "Depot / Special run"
    assert not looks_like_raw_id(r4)

    # 4. Unknown BMTC hash falls back safely
    r5, _l5, _c5, _vd5 = resolver.resolve(
        working_id="BMTC:deadbeef1234",
        route_hint=None,
        bus_type=BusType.ORDINARY,
    )
    assert r5 == "Route not in timetable"
    assert not looks_like_raw_id(r5)


def test_version_and_no_raw_id_leaks_across_apis():
    cfg = load_settings()
    if not cfg.db_path.exists():
        pytest.skip("bmtc.db absent")

    app = create_app(cfg)
    with TestClient(app) as client:
        ver = client.get("/api/version")
        assert ver.status_code == 200
        vj = ver.json()
        assert vj["db_available"] is True
        assert vj["db_build_hash"]

        for url in [
            "/api/live?bbox=77.50,12.90,77.70,13.05",
            "/api/search?q=Majestic",
            "/api/search?q=500ca",
            "/api/plan?from=12.9767,77.5713&to=12.9177,77.6238&when=09:30",
        ]:
            resp = client.get(url)
            assert resp.status_code == 200, url
            leaks = scan_payload_for_id_leaks(resp.json(), url)
            assert leaks == [], f"ID leak in {url}: {leaks[:5]}"

        sr = client.get("/api/search?q=Majestic").json()
        stop_id = sr["stops"][0]["stop_id"]
        sr2 = client.get("/api/search?q=500").json()
        route_id = sr2["routes"][0]["route_id"]

        for url in [f"/api/stop/{stop_id}/arrivals", f"/api/route/{route_id}"]:
            resp = client.get(url)
            assert resp.status_code == 200, url
            leaks = scan_payload_for_id_leaks(resp.json(), url)
            assert leaks == [], f"ID leak in {url}: {leaks[:5]}"


def test_serverless_missing_db_never_returns_raw_ids(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("BMTC_DB_PATH", str(tmp_path / "does_not_exist.db"))
    monkeypatch.setenv("BMTC_SNAPSHOT_PATH", str(tmp_path / "snap.json"))
    cfg = load_settings()
    db = DatabaseStore(cfg.db_path)
    ver = db.get_version_info()
    assert ver["db_available"] is False

    resolver = RouteKeyResolver(cfg.routes_lookup_path)
    if cfg.routes_lookup_path.exists():
        sample_key = next(iter(resolver._static_map.keys()))
        rno, _lname, _cands, _vd = resolver.resolve(
            working_id=sample_key + "~1",
            route_hint=None,
            bus_type=BusType.ORDINARY,
        )
        assert rno and not looks_like_raw_id(rno)


def test_live_proxy_endpoint_resolves_keys_and_caches(monkeypatch):
    import api.live_proxy as live_proxy

    live_proxy._CACHED_BUSES = []
    live_proxy._CACHED_EPOCH = 0.0

    class FakeResp:
        def __init__(self, payload: object, status_code: int = 200) -> None:
            self._payload = payload
            self.status_code = status_code

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                raise RuntimeError(f"HTTP {self.status_code}")

        def json(self) -> object:
            return self._payload

    class FakeAsyncClient:
        def __init__(self, *args, **kwargs) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb) -> None:
            return None

        async def get(self, url: str):
            if "vehicles_info" in url:
                return FakeResp({"v": {"KA57F5005": {"service": "Vayu Vajra"}}})
            return FakeResp(
                {
                    "fmt": 2,
                    "t": 1700000000,
                    "v": [
                        ["KA57F4004", "BMTC:deadbeef1234~1", 12.9716, 77.5946, 90.0, 1700000000, "h", []],
                        ["KA57F5005", "c:KIA-7A", 12.9720, 77.5950, 180.0, 1700000000, "aV", []],
                        ["KA57F6006", "B18205", 12.9730, 77.5960, 0.0, 1700000000, "F", []],
                    ],
                }
            )

    monkeypatch.setattr(live_proxy.httpx, "AsyncClient", FakeAsyncClient)
    with TestClient(live_proxy.app) as client:
        r = client.get("/api/live-proxy?bbox=77.4,12.8,77.8,13.1")
        assert r.status_code == 200
        j = r.json()
        assert j["source"] == "vercel_proxy"
        assert j["count"] == 3
        leaks = scan_payload_for_id_leaks(j, "live_proxy")
        assert leaks == [], leaks
        names = {b["vehicle_no"]: b["route_no"] for b in j["buses"]}
        assert names["KA57F5005"] == "KIA-7A"
        assert names["KA57F6006"] == "Feeder run"
        assert names["KA57F4004"] == "Route not in timetable"
