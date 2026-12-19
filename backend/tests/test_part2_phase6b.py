"""Part 2 (6B) regression tests: route_desc fluff stripping and hebbl cross fuzzy search."""

from __future__ import annotations

from fastapi.testclient import TestClient

from backend.config import load_settings
from backend.main import create_app
from backend.models import sanitize_route_desc


def test_sanitize_route_desc_removes_marketing_fluff():
    assert sanitize_route_desc("Mobile ticketing; Ordinary") == "Ordinary"
    assert sanitize_route_desc("Mobile ticketing; Vajra") == "Vajra"
    assert sanitize_route_desc("Express Vistara; Mobile ticketing") == "Express Vistara"
    assert (
        sanitize_route_desc("From BMTC's own route data (Namma BMTC app), added by reclaim.city")
        == ""
    )


def test_hebbl_cross_regression_and_no_marketing_desc_in_api():
    cfg = load_settings()
    if not (cfg.db_path.exists() or (cfg.api_data_dir / "core.bin.zlib").exists()):
        return
    app = create_app(cfg)
    with TestClient(app) as client:
        r = client.get("/api/search", params={"q": "hebbl cross"})
        assert r.status_code == 200
        stops = r.json()["stops"]
        assert len(stops) >= 1
        assert any("hebbala" in s["stop_name"].lower() for s in stops)

        rl = client.get("/api/routes", params={"limit": 30})
        assert rl.status_code == 200
        for rt in rl.json()["routes"]:
            assert "mobile ticketing" not in (rt.get("route_desc") or "").lower()
