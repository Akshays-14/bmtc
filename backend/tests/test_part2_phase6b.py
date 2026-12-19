"""Part 2 (6B) regression tests: route_desc fluff stripping, hebbl cross fuzzy search, compressed history DB bounds."""

from __future__ import annotations

import time
from pathlib import Path

from fastapi.testclient import TestClient

from backend.config import load_settings
from backend.history_logger import HistoryLogger
from backend.history_report import compute_history_report
from backend.main import create_app
from backend.models import Bus, BusType, sanitize_route_desc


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
    if not cfg.db_path.exists():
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


def test_compressed_history_chunks_fit_budget_14d(tmp_path: Path):
    hdb = tmp_path / "hist.db"
    hl = HistoryLogger(hdb, sample_seconds=90.0, retention_days=14, max_mb=250.0)
    buses = [
        Bus(
            vehicle_no=f"KA57C{i:04d}",
            route_no=f"500-{i % 15}",
            lat=12.92 + (i % 40) * 0.002,
            lon=77.52 + (i // 40) * 0.002,
            speed=6.2,
            updated_at="2026-12-18T12:00:00Z",
            bus_type=BusType.ORDINARY,
            in_service=True,
            source="reclaim_primary",
        )
        for i in range(400)
    ]
    t0 = time.time() - 7200
    for step in range(20):
        for b in buses:
            b.lat += 0.0004
        hl.record_poll(buses, source="reclaim_primary", ok=True, age_seconds=2.0, error=None, now_epoch=t0 + step * 90.0)

    metrics = hl.get_metrics()
    assert metrics["position_rows"] == 8000
    assert metrics["bytes_per_row_compressed"] < 15.0
    assert metrics["projected_retention_mb"] < 250.0
    rep = compute_history_report(hdb)
    assert rep["status"] == "ok"
