"""Unit and API tests for Phase 1 + Phase 2 features."""

from __future__ import annotations

import asyncio
from datetime import date, datetime, timedelta, timezone
import json
import logging
from pathlib import Path
import time

from fastapi.testclient import TestClient

from backend.alerts import AlertManager
from backend.config import Settings
from backend.db import DatabaseStore
from backend.eta_report import compute_eta_report
from backend.eta_tracker import EtaAccuracyLogger
from backend.history_logger import HistoryLogger
from backend.history_report import compute_history_report
from backend.live_poller import LiveFeedPoller, parse_gtfs_rt_snapshot, parse_live_snapshot
from backend.main import create_app
from backend.models import Bus, BusModelResolver, BusType, BusTypeClassifier, EtaLabel
from backend.planner import JourneyPlanner
from backend.prep import build_database, parse_gtfs_time_sec
from backend.refresh_gtfs import rollback_database, run_refresh

SAMPLES_DIR = Path(__file__).resolve().parents[2] / "docs" / "samples"
SW_FILE = Path(__file__).resolve().parents[2] / "frontend" / "public" / "sw.js"

SHARED_BUS_TYPES = Path(__file__).resolve().parents[2] / "shared" / "bus_types.json"
SHARED_FARES_FALLBACK = (
    Path(__file__).resolve().parents[2] / "shared" / "fares_fallback.json"
)
SHARED_HELPLINES = Path(__file__).resolve().parents[2] / "shared" / "helplines.json"
_IST = timezone(timedelta(hours=5, minutes=30))


def _write_mini_gtfs(gtfs_dir: Path) -> None:
    gtfs_dir.mkdir(parents=True, exist_ok=True)
    (gtfs_dir / "agency.txt").write_text(
        "agency_id,agency_name,agency_url,agency_timezone,agency_lang\n"
        "BMTC,BMTC,https://mybmtc.karnataka.gov.in,Asia/Kolkata,en\n",
        encoding="utf-8",
    )
    (gtfs_dir / "calendar.txt").write_text(
        "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
        "WEEKDAY,1,1,1,1,1,0,0,20261109,20271109\n"
        "SUNDAY,0,0,0,0,0,0,1,20261109,20271109\n"
        "ALL,1,1,1,1,1,1,1,20261109,20271109\n",
        encoding="utf-8",
    )
    (gtfs_dir / "translations.txt").write_text(
        "table_name,field_name,record_id,language,translation\n"
        "stops,stop_name,S1,kn,ಮೆಜೆಸ್ಟಿಕ್ ಬಸ್ ನಿಲ್ದಾಣ\n"
        "stops,stop_name,S3,kn,ಸಿಲ್ಕ್ ಬೋರ್ಡ್\n",
        encoding="utf-8",
    )
    (gtfs_dir / "stops.txt").write_text(
        "stop_id,stop_code,stop_name,stop_desc,stop_lat,stop_lon,zone_id,stop_url,location_type,parent_station,platform_code,wheelchair_boarding\n"
        "S1,1001,Majestic Bus Station,,12.9767,77.5713,S1,,,,,\n"
        "S2,1002,Majestic Metro,,12.9756,77.5721,S2,,,,,\n"
        "S3,1003,Silk Board Junction,,12.9177,77.6238,S3,,,,,\n"
        "S4,1004,Koramangala Water Tank,,12.9345,77.6201,S4,,,,,\n"
        "S5,1005,ITPL,,12.9875,77.7364,S5,,,,,\n",
        encoding="utf-8",
    )
    (gtfs_dir / "routes.txt").write_text(
        "route_id,agency_id,route_short_name,route_long_name,route_desc,route_type,route_url\n"
        "R500CA,BMTC,500-CA,Banashankari to ITPL,Vajra,3,\n"
        "BMTC-API:500CA,BMTC,500-CA,Banashankari to ITPL,Ordinary,3,\n"
        "R500,BMTC,500,Banashankari to Hebbal,Ordinary,3,\n"
        "R335E,BMTC,335-E,Majestic to ITPL,Ordinary,3,\n"
        "R201,BMTC,201,Silk Board to ITPL,Ordinary,3,\n"
        "RKIA8,BMTC,KIA-8C,Electronic City to Airport,Vayu Vajra,3,\n",
        encoding="utf-8",
    )
    (gtfs_dir / "trips.txt").write_text(
        "route_id,service_id,trip_id,trip_headsign,trip_short_name,direction_id,shape_id,wheelchair_accessible,bikes_allowed\n"
        "R500CA,WEEKDAY,T1,ITPL,T1,0,SH1,0,0\n"
        "R500CA,SUNDAY,T1_SUN,ITPL,T1_SUN,0,SH1,0,0\n"
        "R500,ALL,T2,Hebbal,T2,0,SH1,0,0\n"
        "R335E,ALL,T_LATE,ITPL,T_LATE,0,SH1,0,0\n"
        "R201,ALL,T_XFER_OK,ITPL,T_XFER_OK,0,SH2,0,0\n"
        "R201,ALL,T_XFER_LATE,ITPL,T_XFER_LATE,0,SH2,0,0\n",
        encoding="utf-8",
    )
    (gtfs_dir / "stop_times.txt").write_text(
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence,shape_dist_traveled,timepoint\n"
        "T1,08:00:00,08:00:00,S1,1,0,1\n"
        "T1,08:20:00,08:20:00,S3,2,5000,1\n"
        "T1_SUN,09:30:00,09:30:00,S1,1,0,1\n"
        "T1_SUN,09:50:00,09:50:00,S3,2,5000,1\n"
        "T2,08:05:00,08:05:00,S1,1,0,1\n"
        "T2,08:22:00,08:22:00,S4,2,4500,1\n"
        "T_LATE,25:15:00,25:15:00,S1,1,0,1\n"
        "T_LATE,25:45:00,25:45:00,S3,2,5000,1\n"
        "T_XFER_OK,08:30:00,08:30:00,S4,1,0,1\n"
        "T_XFER_OK,09:05:00,09:05:00,S5,2,9000,1\n"
        "T_XFER_LATE,11:30:00,11:30:00,S4,1,0,1\n"
        "T_XFER_LATE,12:05:00,12:05:00,S5,2,9000,1\n",
        encoding="utf-8",
    )
    (gtfs_dir / "shapes.txt").write_text(
        "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled\n"
        "SH1,12.9767,77.5713,0,0\n"
        "SH1,12.9500,77.5950,1,3500\n"
        "SH1,12.9177,77.6238,2,7000\n"
        "SH2,12.9345,77.6201,0,0\n"
        "SH2,12.9875,77.7364,1,9000\n",
        encoding="utf-8",
    )
    (gtfs_dir / "fare_attributes.txt").write_text(
        "fare_id,price,currency_type,payment_method,transfers,transfer_duration,agency_id\n"
        "F10,10.00,INR,0,0,0,BMTC\n"
        "F45,45.00,INR,0,0,0,BMTC\n",
        encoding="utf-8",
    )
    (gtfs_dir / "fare_rules.txt").write_text(
        "fare_id,route_id,origin_id,destination_id,contains_id\n"
        "F45,R500CA,S1,S3,\n"
        "F10,R500,S1,S4,\n",
        encoding="utf-8",
    )


def _make_settings(
    tmp_path: Path,
    holidays: frozenset[str] = frozenset(),
    enable_debug_endpoints: bool = True,
) -> Settings:
    gtfs_dir = tmp_path / "gtfs"
    db_path = tmp_path / "data" / "bmtc.db"
    _write_mini_gtfs(gtfs_dir)
    build_database(gtfs_dir, db_path)
    return Settings(
        db_path=db_path,
        gtfs_dir=gtfs_dir,
        snapshot_path=tmp_path / "data" / "live_snapshot.json",
        eta_log_path=tmp_path / "data" / "eta_log.db",
        bus_types_path=SHARED_BUS_TYPES,
        helplines_path=SHARED_HELPLINES,
        fares_fallback_path=SHARED_FARES_FALLBACK,
        frontend_dist_dir=tmp_path / "dist_missing",
        live_vehicles_url="http://invalid.local/vehicles.json",
        live_info_url="http://invalid.local/vehicles_info.json",
        live_trip_updates_url="http://invalid.local/trip_updates.json",
        poll_interval_seconds=10.0,
        upstream_timeout_seconds=2.0,
        cors_origins=("*",),
        enable_poller=False,
        enable_debug_endpoints=enable_debug_endpoints,
        live_stale_fix_seconds=180,
        live_hide_fix_seconds=900,
        live_max_jump_mps=40.0,
        live_min_jitter_m=8.0,
        planner_max_walk_m=600.0,
        planner_max_transfer_wait_s=1800,
        planner_timeout_s=1.2,
        holidays=holidays,
    )


def test_search_ranking_deduplication_and_kannada(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    app = create_app(cfg)
    client = TestClient(app)

    # Deduplicates duplicate 500-CA listings sharing route_short_name + route_long_name
    resp = client.get("/api/search", params={"q": "500-CA"})
    assert resp.status_code == 200
    routes = resp.json()["routes"]
    matching = [r for r in routes if r["route_short_name"] == "500-CA"]
    assert len(matching) == 1
    assert matching[0]["route_id"] == "R500CA"

    # Exact & shorter route ranks first
    resp_500 = client.get("/api/search", params={"q": "500"})
    assert resp_500.json()["routes"][0]["route_short_name"] == "500"

    # Typo tolerance & Kannada input search
    resp_typo = client.get("/api/search", params={"q": "majstc"})
    assert any("Majestic" in s["stop_name"] for s in resp_typo.json()["stops"])

    resp_kn = client.get("/api/search", params={"q": "ಮೆಜೆಸ್ಟಿಕ್"})
    assert resp_kn.status_code == 200
    assert resp_kn.json()["stops"][0]["stop_id"] == "S1"


def test_fare_lookup_and_approximate_fallback(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    app = create_app(cfg)
    client = TestClient(app)

    exact = client.get(
        "/api/fare",
        params={"from_stop": "S1", "to_stop": "S3", "service": "vajra", "route_id": "R500CA"},
    ).json()
    assert exact["price"] == 45.0
    assert exact["approximate"] is False
    assert exact["source"] == "gtfs_fare_rules"

    approx = client.get(
        "/api/fare",
        params={"from_stop": "S1", "to_stop": "S5", "service": "ordinary"},
    ).json()
    assert approx["approximate"] is True
    assert approx["source"] == "distance_estimate"
    assert 10.0 <= approx["price"] <= 45.0


def test_post_midnight_times_and_calendar_weekday_sunday(tmp_path: Path) -> None:
    assert parse_gtfs_time_sec("25:15:00") == 25 * 3600 + 15 * 60
    assert parse_gtfs_time_sec("26:59:46") == 26 * 3600 + 59 * 60 + 46

    cfg = _make_settings(tmp_path, holidays=frozenset({"20261214"}))
    db_store = DatabaseStore(
        cfg.db_path,
        fares_fallback_path=cfg.fares_fallback_path,
        holidays=cfg.holidays,
    )

    # 2026-12-15 is Tuesday -> WEEKDAY
    tt_weekday = db_store.get_timetable("R500CA", 0, "S1", date(2026, 12, 15))
    assert [d["time"] for d in tt_weekday["departures"]] == ["08:00"]

    # 2026-12-13 is Sunday -> SUNDAY
    tt_sun = db_store.get_timetable("R500CA", 0, "S1", date(2026, 12, 13))
    assert [d["time"] for d in tt_sun["departures"]] == ["09:30"]

    # 2026-12-14 is Monday marked as holiday -> uses SUNDAY schedule!
    tt_hol = db_store.get_timetable("R500CA", 0, "S1", date(2026, 12, 14))
    assert tt_hol["day_type"] == "holiday_sunday"
    assert [d["time"] for d in tt_hol["departures"]] == ["09:30"]

    # Post-midnight arrival check at 01:05 AM on 2026-12-15 finds T_LATE (25:15:00)
    early_am = datetime(2026, 12, 15, 1, 5, 0, tzinfo=_IST)
    arr = db_store.get_stop_scheduled_arrivals("S1", now_dt=early_am, window_minutes=60)
    assert any(a["trip_id"] == "T_LATE" and a["eta_seconds"] == 600 for a in arr["scheduled_arrivals"])


def test_transfer_wait_cap_in_planner(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    db_store = DatabaseStore(cfg.db_path, fares_fallback_path=cfg.fares_fallback_path)
    classifier = BusTypeClassifier(cfg.bus_types_path)
    planner = JourneyPlanner(
        db_store=db_store,
        classifier=classifier,
        max_walk_m=600.0,
        max_transfer_wait_s=1800,  # 30 min max wait
    )

    # S1 -> S5 via S4: T2 arrives S4 at 08:22, T_XFER_OK departs 08:30 (8 min wait <= 30 min)
    when_ok = datetime(2026, 12, 15, 8, 0, 0, tzinfo=_IST)
    res_ok = planner.plan("S1", "S5", when_dt=when_ok)
    assert len(res_ok["options"]) >= 1
    assert res_ok["options"][0]["transfers"] == 1
    assert res_ok["options"][0]["legs"][0]["route_no"] == "500"
    assert res_ok["options"][0]["legs"][1]["route_no"] == "201"

    # At 08:15, T2 is missed; only T_XFER_LATE exists at 11:30 (>30 min wait) -> rejected!
    # Wait: if we depart at 08:00 with max_transfer_wait_s=120 (2 min), 8 min wait is rejected!
    strict_planner = JourneyPlanner(
        db_store=db_store,
        classifier=classifier,
        max_walk_m=600.0,
        max_transfer_wait_s=120,
    )
    res_rejected = strict_planner.plan("S1", "S5", when_dt=when_ok)
    assert res_rejected["options"] == []


def test_bad_record_handling_bus_types_and_eta_labelling(
    tmp_path: Path, caplog
) -> None:
    cfg = _make_settings(tmp_path)
    db_store = DatabaseStore(cfg.db_path, fares_fallback_path=cfg.fares_fallback_path)
    classifier = BusTypeClassifier(cfg.bus_types_path)
    now_ep = time.time()

    vehicles_payload = {
        "t": int(now_ep),
        "fmt": 2,
        "v": [
            ["KA57F1001", "R500CA", 12.9767, 77.5713, 140, int(now_ep), "aV", []],
            ["KA57F1002", "R500", 12.9767, 77.5713, 140, int(now_ep), "?", []],
            ["KA57F1003", "R500", 12.9767, 77.5713, 140, int(now_ep), "?", []],
            ["KA57DEPOT", "R500", 12.9767, 77.5713, 0, int(now_ep), "Dn", []],
            ["", "R500", 12.9716, 77.5946, 0, int(now_ep), "", []],
            ["KA57BAD1", "R500", "nan", 77.59, 0, int(now_ep), "", []],
            ["KA57BAD2", "R500", 95.0, 77.59, 0, int(now_ep), "", []],
            ["KA57BAD3", "R500", 0.0, 0.0, 0, int(now_ep), "", []],
            ["SHORT"],
        ],
    }
    info_payload = {
        "v": {
            "KA57F1001": {"ac": True, "service": "Vajra (AC)"},
            "KA57F1002": {"service": "Experimental Hyperbus"},
            "KA57DEPOT": {"status": "no_trip"},
        }
    }
    tu_payload = {
        "entity": [
            {
                "id": "tu-KA57F1001",
                "tripUpdate": {
                    "trip": {"tripId": "T1", "routeId": "R500CA"},
                    "stopTimeUpdate": [
                        {"stopId": "S3", "arrival": {"time": str(int(now_ep) + 300)}},
                        {"stopId": "S1", "arrival": {"time": str(int(now_ep) - 500)}},  # negative ignored
                    ],
                },
            }
        ]
    }

    with caplog.at_level(logging.WARNING):
        buses, meta = parse_live_snapshot(
            vehicles_payload,
            info_payload,
            tu_payload,
            classifier,
            db_store,
            now_epoch=now_ep,
        )

    assert meta["dropped"] == 5
    assert len(buses) == 4
    assert buses[0].bus_type == BusType.VAJRA
    assert buses[0].eta_label == EtaLabel.LIVE
    assert buses[0].next_stop_id == "S3"
    assert buses[0].next_stop_eta_seconds >= 0
    assert buses[1].bus_type == BusType.UNKNOWN
    assert buses[2].bus_type == BusType.UNKNOWN
    assert buses[2].eta_label == EtaLabel.ESTIMATED
    assert buses[3].in_service is False
    flag_warnings = [r for r in caplog.records if "Unrecognized live flag" in r.message]
    assert len(flag_warnings) == 1


def test_bbox_filter_and_stale_snapshot_behavior(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    db_store = DatabaseStore(cfg.db_path, fares_fallback_path=cfg.fares_fallback_path)
    classifier = BusTypeClassifier(cfg.bus_types_path)

    should_fail = False

    async def fake_fetcher(url: str, _timeout: float):
        if should_fail:
            raise RuntimeError("Upstream 503")
        if "vehicles_info" in url:
            return {
                "v": {
                    "KA57F0001": {"ac": True, "service": "Vayu Vajra (airport)"},
                    "KA57F0002": {"electric": True, "ac": False},
                }
            }
        if "trip_updates" in url:
            return {"entity": []}
        return {
            "t": int(time.time()),
            "fmt": 2,
            "v": [
                ["KA57F0001", "RKIA8", 12.9716, 77.5946, 45, int(time.time()), "aK", []],
                ["KA57F0002", "R500", 13.1000, 77.7000, 120, int(time.time()), "e", []],
                "corrupt-row",
            ],
        }

    poller = LiveFeedPoller(
        vehicles_url=cfg.live_vehicles_url,
        info_url=cfg.live_info_url,
        trip_updates_url=cfg.live_trip_updates_url,
        snapshot_path=cfg.snapshot_path,
        poll_interval_seconds=10.0,
        timeout_seconds=2.0,
        classifier=classifier,
        db_store=db_store,
        fetcher=fake_fetcher,
    )

    assert asyncio.run(poller.poll_once()) is True

    app = create_app(cfg, poller_override=poller)
    client = TestClient(app)

    health = client.get("/api/health").json()
    assert health["db"] == "ok"
    assert health["live_count"] == 2
    assert health["bad_records_last"] == 1

    live_in_box = client.get("/api/live", params={"bbox": "77.55,12.95,77.62,13.00"}).json()
    assert live_in_box["stale"] is False
    assert live_in_box["count"] == 1
    assert live_in_box["buses"][0]["bus_type"] == "vayu_vajra"

    should_fail = True
    assert asyncio.run(poller.poll_once()) is False
    stale_resp = client.get("/api/live").json()
    assert stale_resp["stale"] is True
    assert stale_resp["age_seconds"] is not None
    assert stale_resp["count"] == 2


def test_from_to_search_to_plan_flow(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    app = create_app(cfg)
    client = TestClient(app)

    # Simulate user searching FROM stop and TO stop, then running /api/plan
    from_res = client.get("/api/search", params={"q": "Majestic"}).json()
    assert len(from_res["stops"]) >= 1
    origin_id = from_res["stops"][0]["stop_id"]

    to_res = client.get("/api/search", params={"q": "Silk Board"}).json()
    assert len(to_res["stops"]) >= 1
    dest_id = to_res["stops"][0]["stop_id"]

    plan_res = client.get(
        "/api/plan",
        params={"from": origin_id, "to": dest_id, "when": "07:55"},
    )
    assert plan_res.status_code == 200
    body = plan_res.json()
    assert len(body["options"]) >= 1
    first_leg = body["options"][0]["legs"][0]
    assert first_leg["route_no"] in ("500-CA", "335-E", "500")
    assert body["options"][0]["fare"]["price"] > 0


def test_fare_screen_endpoints_passengers_routes_and_chart(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    app = create_app(cfg)
    client = TestClient(app)

    fare = client.get(
        "/api/fare",
        params={"from_stop": "S1", "to_stop": "S3", "service": "vajra", "passengers": 2},
    )
    assert fare.status_code == 200
    f_json = fare.json()
    assert f_json["unit_price"] == 45.0
    assert f_json["price"] == 90.0
    assert f_json["passengers"] == 2
    assert f_json["approximate"] is False
    assert any(r["route_short_name"] == "500-CA" for r in f_json["routes_covering"])

    kia_fare = client.get(
        "/api/fare",
        params={"from_stop": "S1", "to_stop": "S5", "service": "vayu_vajra"},
    ).json()
    assert kia_fare["approximate"] is True
    assert kia_fare["airport_note"] is not None

    chart = client.get("/api/fare/chart")
    assert chart.status_code == 200
    assert len(chart.json()["categories"]) >= 3

    routes_list = client.get("/api/routes", params={"q": "500"})
    assert routes_list.status_code == 200
    assert routes_list.json()["total"] >= 2


def test_safe_old_non_lowfloor_and_eta_unavailable(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    db_store = DatabaseStore(cfg.db_path, fares_fallback_path=cfg.fares_fallback_path)
    classifier = BusTypeClassifier(cfg.bus_types_path)

    # Uncertain bus (low_floor omitted) -> ordinary, NOT old_non_lowfloor
    bt_uncertain, _ = classifier.classify({"status": "waiting_for_next_trip"}, "")
    assert bt_uncertain == BusType.ORDINARY

    # Explicit low_floor=False with recognized ordinary service -> old_non_lowfloor
    bt_old, _ = classifier.classify({"low_floor": False, "service": "Ordinary"}, "")
    assert bt_old == BusType.OLD_NON_LOWFLOOR

    # Unrecognized flag even with low_floor=False -> unknown (safe fallback)
    bt_unk, _ = classifier.classify({"low_floor": False}, "?")
    assert bt_unk == BusType.UNKNOWN

    # Live bus with no matched route/trip -> eta_status == "ETA unavailable"
    now_ep = time.time()
    buses, _meta = parse_live_snapshot(
        {"t": int(now_ep), "fmt": 2, "v": [["KA57UNMATCHED", "B9999", 12.97, 77.59, 0, int(now_ep), "", []]]},
        {"v": {}},
        {"entity": []},
        classifier,
        db_store,
        now_epoch=now_ep,
    )
    assert len(buses) == 1
    assert buses[0].eta_label is None
    assert buses[0].eta_status == "ETA unavailable"
    assert buses[0].upcoming_stops == []


def test_real_sample_bus_type_mapping_and_debug_flags_gating(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path, enable_debug_endpoints=True)
    db_store = DatabaseStore(cfg.db_path, fares_fallback_path=cfg.fares_fallback_path)
    classifier = BusTypeClassifier(cfg.bus_types_path)

    vehicles_sample = json.loads(
        (SAMPLES_DIR / "vehicles_sample.json").read_text(encoding="utf-8")
    )
    info_sample = json.loads(
        (SAMPLES_DIR / "vehicles_info_sample.json").read_text(encoding="utf-8")
    )
    defined_types = set(BusType)

    shift = int(time.time()) - int(vehicles_sample["t"])
    fresh_sample = {
        **vehicles_sample,
        "t": int(vehicles_sample["t"]) + shift,
        "v": [
            [row[0], row[1], row[2], row[3], row[4], int(row[5]) + shift, *row[6:]]
            for row in vehicles_sample["v"]
        ],
    }

    async def sample_fetcher(url: str, _timeout: float):
        if "vehicles_info" in url:
            return info_sample
        if "trip_updates" in url:
            return {"entity": []}
        return fresh_sample

    poller = LiveFeedPoller(
        vehicles_url=cfg.live_vehicles_url,
        info_url=cfg.live_info_url,
        trip_updates_url=cfg.live_trip_updates_url,
        snapshot_path=cfg.snapshot_path,
        poll_interval_seconds=10.0,
        timeout_seconds=2.0,
        classifier=classifier,
        db_store=db_store,
        fetcher=sample_fetcher,
    )
    assert asyncio.run(poller.poll_once()) is True

    all_parsed, _ = parse_live_snapshot(
        vehicles_sample,
        info_sample,
        None,
        classifier,
        db_store,
        now_epoch=float(vehicles_sample["t"]),
    )
    assert len(all_parsed) == len(vehicles_sample["v"])
    for b in all_parsed:
        assert b.bus_type in defined_types

    snap = poller.get_snapshot(include_out_of_service=True)
    assert snap["total_count"] == len(vehicles_sample["v"])
    assert snap["count"] >= len(vehicles_sample["v"]) - 5
    for b in snap["buses"]:
        assert BusType(b["bus_type"]) in defined_types

    # /api/debug/flags works when enabled, returns 404 when disabled
    app_on = create_app(cfg, poller_override=poller)
    res_on = TestClient(app_on).get("/api/debug/flags")
    assert res_on.status_code == 200
    dbg = res_on.json()
    assert dbg["bus_count"] == len(vehicles_sample["v"])
    assert "service" in dbg["distributions"]

    cfg_off = _make_settings(tmp_path / "prod", enable_debug_endpoints=False)
    app_off = create_app(cfg_off, poller_override=poller)
    assert TestClient(app_off).get("/api/debug/flags").status_code == 404


def test_live_filters_jitter_jump_stops_away_and_bunching(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    db_store = DatabaseStore(cfg.db_path, fares_fallback_path=cfg.fares_fallback_path)
    classifier = BusTypeClassifier(cfg.bus_types_path)

    poll_idx = {"i": 0}
    t0 = time.time() - 30

    async def seq_fetcher(url: str, _timeout: float):
        if "vehicles_info" in url:
            return {
                "v": {
                    "KA57AC1": {"ac": True, "service": "Vajra (AC)"},
                    "KA57AC2": {"ac": True, "service": "Vajra (AC)"},
                    "KA57OLD": {"service": "Ordinary"},
                }
            }
        if "trip_updates" in url:
            return {"entity": []}
        step = poll_idx["i"]
        if step == 0:
            return {
                "t": int(t0),
                "fmt": 2,
                "v": [
                    ["KA57AC1", "R500CA", 12.9767, 77.5713, 120, int(t0), "aV", []],
                    ["KA57AC2", "R500CA", 12.9769, 77.5715, 120, int(t0), "aV", []],
                    ["KA57OLD", "R500", 12.9767, 77.5713, 120, int(t0), "", []],
                ],
            }
        if step == 1:
            # 3m jitter on KA57AC1 (< 8m threshold) -> held; 4km single-poll spike on KA57AC2 -> ignored
            return {
                "t": int(t0 + 10),
                "fmt": 2,
                "v": [
                    ["KA57AC1", "R500CA", 12.97672, 77.57131, 120, int(t0 + 10), "aV", []],
                    ["KA57AC2", "R500CA", 13.0200, 77.6200, 120, int(t0 + 10), "aV", []],
                    ["KA57OLD", "R500", 12.9767, 77.5713, 120, int(t0 - 1000), "", []],
                ],
            }
        # Valid 120m step over 15s -> estimated speed updates (~8 m/s)
        return {
            "t": int(t0 + 25),
            "fmt": 2,
            "v": [
                ["KA57AC1", "R500CA", 12.9756, 77.5713, 120, int(t0 + 25), "aV", []],
                ["KA57AC2", "R500CA", 12.9769, 77.5715, 120, int(t0 + 25), "aV", []],
            ],
        }

    poller = LiveFeedPoller(
        vehicles_url=cfg.live_vehicles_url,
        info_url=cfg.live_info_url,
        trip_updates_url=cfg.live_trip_updates_url,
        snapshot_path=cfg.snapshot_path,
        poll_interval_seconds=10.0,
        timeout_seconds=2.0,
        classifier=classifier,
        db_store=db_store,
        fetcher=seq_fetcher,
    )
    assert asyncio.run(poller.poll_once()) is True
    poll_idx["i"] = 1
    assert asyncio.run(poller.poll_once()) is True
    snap1 = poller.get_snapshot()
    # KA57AC1 held at 12.97670, KA57AC2 teleport rejected (~12.9769), KA57OLD (>900s old) hidden!
    by_v = {b["vehicle_no"]: b for b in snap1["buses"]}
    assert set(by_v.keys()) == {"KA57AC1", "KA57AC2"}
    assert by_v["KA57AC1"]["lat"] == 12.9767
    assert abs(by_v["KA57AC2"]["lat"] - 12.9769) < 0.001

    poll_idx["i"] = 2
    assert asyncio.run(poller.poll_once()) is True
    bus_detail = poller.get_bus("KA57AC1")
    assert bus_detail is not None
    assert bus_detail["bus"]["speed"] is not None and bus_detail["bus"]["speed"] > 3.0
    assert len(bus_detail["bus"]["upcoming_stops"]) >= 1
    assert bus_detail["bus"]["upcoming_stops"][0]["stops_away"] >= 1
    assert bus_detail["bus"]["upcoming_stops"][0]["distance_along_m"] is not None

    # Test API filters & route bunching detection
    app = create_app(cfg, poller_override=poller)
    client = TestClient(app)
    ac_res = client.get("/api/live", params={"types": "ac", "route": "500-CA"}).json()
    assert ac_res["count"] == 2
    assert ac_res["filter_counts"]["ac"] == 2
    empty_res = client.get("/api/live", params={"types": "electric"}).json()
    assert empty_res["count"] == 0

    route_live = client.get("/api/route/R500CA/live").json()
    assert len(route_live["bunching_pairs"]) == 1
    assert route_live["bus_positions"][0]["bunched"] is True


def test_eta_accuracy_logger_derived_kannada_routes_and_sw_strategy(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    db_store = DatabaseStore(cfg.db_path, fares_fallback_path=cfg.fares_fallback_path)
    classifier = BusTypeClassifier(cfg.bus_types_path)
    tracker = EtaAccuracyLogger(cfg.eta_log_path)

    t0 = 1790000000.0
    buses0, _ = parse_live_snapshot(
        {
            "t": int(t0),
            "fmt": 2,
            "v": [["KA57E1", "R500", 12.9767, 77.5713, 90, int(t0), "", [1, 120]]],
        },
        {"v": {"KA57E1": {"service": "Ordinary"}}},
        {
            "entity": [
                {
                    "id": "tu-KA57E1",
                    "tripUpdate": {
                        "trip": {"tripId": "T2", "routeId": "R500"},
                        "stopTimeUpdate": [
                            {"stopId": "S2", "arrival": {"time": str(int(t0) + 120)}},
                        ],
                    },
                }
            ]
        },
        classifier,
        db_store,
        now_epoch=t0,
    )
    tracker.record_poll(buses0, db_store, t0)

    # Simulate bus arriving near S2 (12.9756, 77.5721) 15s later than predicted (+135s)
    t1 = t0 + 135.0
    buses1, _ = parse_live_snapshot(
        {
            "t": int(t1),
            "fmt": 2,
            "v": [["KA57E1", "R500", 12.9756, 77.5721, 90, int(t1), "", []]],
        },
        {"v": {"KA57E1": {"service": "Ordinary"}}},
        {"entity": []},
        classifier,
        db_store,
        now_epoch=t1,
    )
    inserted = tracker.record_poll(buses1, db_store, t1)
    assert inserted == 1

    rep = compute_eta_report(cfg.eta_log_path)
    assert rep["total_observations"] == 1
    assert rep["by_label"]["LIVE"]["count"] == 1
    assert rep["by_label"]["LIVE"]["avg_abs_error_s"] == 15.0
    assert rep["by_label"]["LIVE"]["median_abs_error_s"] == 15.0

    # Verify derived Kannada route display name + /api/routes filters
    stats = db_store.get_database_stats()
    assert stats["kannada_routes_derived_count"] >= 1
    r_list = db_store.list_routes(bus_type="vajra", sort="category")
    assert all(r["service_category"] == "vajra" for r in r_list["routes"])
    r_detail = db_store.get_route_detail("R500CA")
    assert r_detail is not None
    assert r_detail["route_long_name_kn_derived"] is True
    assert "ಮೆಜೆಸ್ಟಿಕ್" in (r_detail["route_long_name_kn"] or "")

    # Verify SW caching & update rules in frontend/public/sw.js
    sw_text = SW_FILE.read_text(encoding="utf-8")
    assert "__BUILD_HASH__" in sw_text
    assert "SKIP_WAITING" in sw_text
    assert "/api/live" in sw_text
    assert "/api/meta" in sw_text
    assert "networkFirstWithTimeout" in sw_text


def test_source_failover_recovery_and_both_fail(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    db_store = DatabaseStore(cfg.db_path, fares_fallback_path=cfg.fares_fallback_path)
    classifier = BusTypeClassifier(cfg.bus_types_path)

    state = {"mode": "primary_ok"}

    async def failover_fetcher(url: str, _timeout: float):
        now_ep = int(time.time())
        if "vehicles_info" in url:
            return {"v": {"KA57P1": {"service": "Vajra (AC)", "ac": True}}}
        if "trip_updates" in url:
            return {"entity": []}
        mode = state["mode"]
        if "vehicle_positions" in url:
            if mode == "both_fail":
                raise RuntimeError("gtfs_rt_down")
            return {
                "header": {"timestamp": str(now_ep)},
                "entity": [
                    {
                        "id": "KA57P1",
                        "vehicle": {
                            "trip": {"tripId": "T1", "routeId": "R500CA"},
                            "position": {"latitude": 12.9767, "longitude": 77.5713, "bearing": 90.0},
                            "timestamp": str(now_ep),
                            "vehicle": {"id": "KA57P1"},
                        },
                    }
                ],
            }
        # primary vehicles.json
        if mode == "primary_fail":
            raise RuntimeError("primary_503")
        if mode == "primary_junk":
            return {"bad": "schema"}
        if mode == "primary_stale":
            return {
                "t": now_ep - 300,
                "fmt": 2,
                "v": [["KA57P1", "R500CA", 12.9767, 77.5713, 90, now_ep - 300, "aV", []]],
            }
        if mode == "both_fail":
            raise RuntimeError("primary_down")
        return {
            "t": now_ep,
            "fmt": 2,
            "v": [["KA57P1", "R500CA", 12.9767, 77.5713, 90, now_ep, "aV", []]],
        }

    poller = LiveFeedPoller(
        vehicles_url=cfg.live_vehicles_url,
        info_url=cfg.live_info_url,
        trip_updates_url=cfg.live_trip_updates_url,
        vehicle_positions_url=cfg.live_vehicle_positions_url,
        snapshot_path=cfg.snapshot_path,
        poll_interval_seconds=10.0,
        timeout_seconds=2.0,
        classifier=classifier,
        db_store=db_store,
        fetcher=failover_fetcher,
        source_stale_threshold_seconds=60.0,
        source_min_healthy_buses=1,
    )

    assert asyncio.run(poller.poll_once()) is True
    assert poller.health_info(poller_enabled=False)["live_source"] == "reclaim_primary"

    # 1. Primary fails -> GTFS-RT fallback
    state["mode"] = "primary_fail"
    assert asyncio.run(poller.poll_once()) is True
    assert poller.get_snapshot()["source"] == "reclaim_gtfs_rt"
    assert poller.get_snapshot()["buses"][0]["source"] == "reclaim_gtfs_rt"

    # 2. Primary returns junk -> stays on fallback
    state["mode"] = "primary_junk"
    assert asyncio.run(poller.poll_once()) is True
    assert poller.get_snapshot()["source"] == "reclaim_gtfs_rt"

    # 3. Primary stale (>60s) -> stays on fallback
    state["mode"] = "primary_stale"
    assert asyncio.run(poller.poll_once()) is True
    assert poller.get_snapshot()["source"] == "reclaim_gtfs_rt"

    # 4. Both fail -> serves last good snapshot with stale=True
    state["mode"] = "both_fail"
    assert asyncio.run(poller.poll_once()) is False
    snap_both_fail = poller.get_snapshot()
    assert snap_both_fail["stale"] is True
    assert snap_both_fail["count"] == 1

    # 5. Primary recovers -> automatically switches back to reclaim_primary
    state["mode"] = "primary_ok"
    assert asyncio.run(poller.poll_once()) is True
    assert poller.get_snapshot()["source"] == "reclaim_primary"
    assert poller.health_info(poller_enabled=False)["source_switches"] == 2


def test_history_sampling_retention_cleanup_and_reports(tmp_path: Path) -> None:
    hist_db = tmp_path / "data" / "history.db"
    hl = HistoryLogger(hist_db, sample_seconds=30.0, retention_days=7, max_mb=50.0)
    bus = Bus(
        vehicle_no="KA57HIST1",
        route_no="500-CA",
        lat=12.97,
        lon=77.57,
        updated_at="2026-12-14T00:00:00Z",
        bus_type=BusType.VAJRA,
        in_service=True,
        source="reclaim_primary",
    )
    t_old = time.time() - (10 * 86400)
    t_now = time.time()
    hl._last_cleanup_at = t_now - 100.0
    assert hl.record_poll([bus], source="reclaim_primary", ok=True, age_seconds=1.0, error=None, now_epoch=t_old) == 1
    assert hl.record_poll([bus], source="reclaim_primary", ok=True, age_seconds=2.0, error=None, now_epoch=t_now - 10) == 1
    # Within 30s sample_seconds -> skipped position write cleanly
    assert hl.record_poll([bus], source="reclaim_primary", ok=True, age_seconds=3.0, error=None, now_epoch=t_now) == 0

    clean_res = hl.cleanup(now_epoch=t_now)
    assert clean_res["deleted_positions"] == 1
    assert clean_res["deleted_polls"] == 1

    rep = compute_history_report(hist_db)
    assert rep["status"] == "ok"
    assert rep["metrics"]["position_rows"] == 1
    assert len(rep["hourly"]) >= 1


def test_security_rate_limit_health_503_alerts_and_param_validation(tmp_path: Path) -> None:
    # 1. Production startup guard fails if debug endpoints enabled
    prod_bad = Settings(
        db_path=tmp_path / "data" / "bmtc.db",
        gtfs_dir=tmp_path / "gtfs",
        snapshot_path=tmp_path / "data" / "snap.json",
        eta_log_path=tmp_path / "data" / "eta.db",
        bus_types_path=SHARED_BUS_TYPES,
        helplines_path=SHARED_HELPLINES,
        fares_fallback_path=SHARED_FARES_FALLBACK,
        frontend_dist_dir=tmp_path / "dist_missing",
        live_vehicles_url="http://invalid.local/v.json",
        live_info_url="http://invalid.local/i.json",
        live_trip_updates_url="http://invalid.local/tu.json",
        poll_interval_seconds=10.0,
        upstream_timeout_seconds=2.0,
        cors_origins=("https://example.com",),
        enable_poller=False,
        enable_debug_endpoints=True,
        live_stale_fix_seconds=180,
        live_hide_fix_seconds=900,
        live_max_jump_mps=40.0,
        live_min_jitter_m=8.0,
        planner_max_walk_m=600.0,
        planner_max_transfer_wait_s=1800,
        planner_timeout_s=1.2,
        holidays=frozenset(),
        env_mode="production",
    )
    try:
        create_app(prod_bad)
        assert False, "Expected RuntimeError for debug endpoints enabled in production"
    except RuntimeError:
        pass

    # 2. Health returns 503 if DB missing OR poller enabled without active task
    cfg_503 = _make_settings(tmp_path)
    app_no_db = create_app(
        Settings(**{**cfg_503.__dict__, "db_path": tmp_path / "missing.db"})
    )
    res_503 = TestClient(app_no_db).get("/api/health")
    assert res_503.status_code == 503
    assert res_503.json()["db"] == "error"

    # 3. Rate limit (429 + Retry-After), security headers, ETag, and bbox validation
    cfg_rl = Settings(**{**cfg_503.__dict__, "rate_limit_plan_rpm": 6})
    client = TestClient(create_app(cfg_rl))

    r_stops = client.get("/api/stops")
    assert r_stops.status_code == 200
    assert "etag" in r_stops.headers
    assert client.get("/api/stops", headers={"If-None-Match": r_stops.headers["etag"]}).status_code == 304

    assert client.get("/api/live", params={"bbox": "77.0,12.0,82.0,17.0"}).status_code == 400
    assert client.get("/api/live", params={"bbox": "185.0,12.0,186.0,13.0"}).status_code == 400

    assert client.post("/api/client-error", json={"message": "UI test error", "component": "map"}).status_code == 200

    statuses = []
    retry_hdr = None
    for _ in range(8):
        r = client.get("/api/plan", params={"from": "S1", "to": "S3", "when": "07:55"})
        statuses.append(r.status_code)
        if r.status_code == 429:
            retry_hdr = r.headers.get("retry-after")
    assert 429 in statuses
    assert retry_hdr is not None and int(retry_hdr) >= 1
    assert "x-request-id" in r.headers
    assert r.headers.get("x-content-type-options") == "nosniff"
    assert "content-security-policy" in r.headers

    # 4. External alerting hook fires on stale feed, bus drop >50%, and error spike
    fired_webhooks: list[dict] = []

    async def fake_hook(_url: str, payload: dict) -> None:
        fired_webhooks.append(payload)

    am = AlertManager(webhook_url="https://hook.local/alert", cooldown_seconds=60.0, sender=fake_hook)
    asyncio.run(am.evaluate(age_seconds=10.0, bus_count=100, consecutive_failures=0, recent_error_rate=0.0, data_dir=tmp_path, now_epoch=1000.0))
    drop_alerts = asyncio.run(am.evaluate(age_seconds=10.0, bus_count=40, consecutive_failures=0, recent_error_rate=0.0, data_dir=tmp_path, now_epoch=1010.0))
    err_alerts = asyncio.run(am.evaluate(age_seconds=150.0, bus_count=40, consecutive_failures=3, recent_error_rate=0.8, data_dir=tmp_path, now_epoch=1020.0))
    assert "bus_count_drop" in drop_alerts
    assert set(err_alerts) >= {"feed_stale", "error_rate_spike"}
    assert len(fired_webhooks) >= 3


def test_gtfs_refresh_verification_rejects_bad_and_rolls_back(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    # 1. Valid refresh builds backup + swaps cleanly
    res = run_refresh(
        gtfs_dir=cfg.gtfs_dir,
        db_path=cfg.db_path,
        bus_types_path=cfg.bus_types_path,
        fares_fallback_path=cfg.fares_fallback_path,
    )
    assert res["status"] == "swapped"
    assert cfg.db_path.with_suffix(".db.bak").exists()

    # 2. Bad/empty GTFS fails verification and preserves existing DB untouched
    bad_gtfs = tmp_path / "bad_gtfs"
    bad_gtfs.mkdir()
    (bad_gtfs / "stops.txt").write_text("stop_id,stop_code,stop_name,stop_lat,stop_lon\n", encoding="utf-8")
    try:
        run_refresh(
            gtfs_dir=bad_gtfs,
            db_path=cfg.db_path,
            bus_types_path=cfg.bus_types_path,
            fares_fallback_path=cfg.fares_fallback_path,
        )
        assert False, "Expected verification failure on empty GTFS"
    except Exception:
        pass
    assert cfg.db_path.exists()
    assert not cfg.db_path.with_suffix(".db.new").exists()

    # 3. Rollback restores backup cleanly
    restored = rollback_database(cfg.db_path)
    assert restored == cfg.db_path
    assert DatabaseStore(cfg.db_path, fares_fallback_path=cfg.fares_fallback_path).health_check() is True


def test_destination_fallback_model_mapping_and_live_3d_fields(tmp_path: Path) -> None:
    cfg = _make_settings(tmp_path)
    db = DatabaseStore(cfg.db_path, fares_fallback_path=cfg.fares_fallback_path)
    classifier = BusTypeClassifier(cfg.bus_types_path)
    model_resolver = BusModelResolver(cfg.bus_models_path, model_set="original")

    # Deterministic model mapping for default 'original' set
    assert model_resolver.resolve(BusType.ORDINARY) == "city-ordinary"
    assert model_resolver.resolve(BusType.OLD_NON_LOWFLOOR) == "city-ordinary"
    assert model_resolver.resolve(BusType.LOW_FLOOR) == "city-lowfloor"
    assert model_resolver.resolve(BusType.FEEDER) == "city-lowfloor"
    assert model_resolver.resolve(BusType.VAJRA) == "ac-coach"
    assert model_resolver.resolve(BusType.AC_VOLVO) == "ac-coach"
    assert model_resolver.resolve(BusType.VAYU_VAJRA) == "airport-ev"
    assert model_resolver.resolve(BusType.ELECTRIC) == "ev-12m"
    assert model_resolver.resolve(BusType.UNKNOWN) == "city-ordinary"

    # Destination fallback chain: trip_headsign -> last stop -> Not available
    assert db.resolve_destination("T1", "R500CA", 0, [])[0] == "ITPL"
    dest_last, dest_last_kn = db.resolve_destination(
        None,
        "NONEXISTENT_ROUTE",
        0,
        [{"stop_id": "S3", "stop_name": "Silk Board", "stop_name_kn": "ಸಿಲ್ಕ್ ಬೋರ್ಡ್"}],
    )
    assert dest_last == "Silk Board"
    assert dest_last_kn == "ಸಿಲ್ಕ್ ಬೋರ್ಡ್"
    assert db.resolve_destination(None, None, None, []) == ("Not available", None)

    now = time.time()
    prev_fixes: dict = {}
    vehicles_payload = {
        "t": int(now),
        "v": [
            ["KA57F5808", "R500CA~0", 12.9767, 77.5713, None, int(now) - 10, "u", []],
            ["KA01UNK999", "NO_SUCH_RT", 12.9500, 77.5800, 120.0, int(now) - 5, "q", []],
        ],
    }
    info_payload = {
        "KA57F5808": {"route": "500-CA", "working": "R500CA~0", "service": "Ordinary"},
        "KA01UNK999": {"service": "MysteryNewType"},
    }
    buses, _ = parse_live_snapshot(
        vehicles_payload,
        info_payload,
        None,
        classifier,
        db,
        now_epoch=now,
        prev_fixes=prev_fixes,
        model_resolver=model_resolver,
    )
    by_v = {b.vehicle_no: b for b in buses}
    assert by_v["KA57F5808"].model_id == "city-ordinary"
    assert by_v["KA57F5808"].destination == "ITPL"
    assert by_v["KA01UNK999"].model_id == "city-ordinary"
    assert by_v["KA01UNK999"].destination == "Not available"

    # Heading derived from consecutive movement (and preserved when parked)
    vehicles_move = {
        "t": int(now) + 12,
        "v": [["KA57F5808", "R500CA~0", 12.9767, 77.5760, None, int(now) + 12, "", []]],
    }
    buses2, _ = parse_live_snapshot(
        vehicles_move,
        info_payload,
        None,
        classifier,
        db,
        now_epoch=now + 12,
        prev_fixes=prev_fixes,
        model_resolver=model_resolver,
    )
    assert buses2[0].heading is not None and 85.0 <= buses2[0].heading <= 95.0

    # /api/live, /api/meta/config, /api/stats include 3D model fields + unknown share
    poller = LiveFeedPoller(
        vehicles_url="http://unused",
        info_url="http://unused",
        snapshot_path=cfg.snapshot_path,
        poll_interval_seconds=10.0,
        timeout_seconds=5.0,
        classifier=classifier,
        db_store=db,
        model_resolver=model_resolver,
    )
    poller._buses = buses
    poller._last_good_epoch = now
    poller._last_poll_ok = True
    poller._rebuild_indexes(buses)

    client = TestClient(create_app(cfg, poller_override=poller))
    cfg_resp = client.get("/api/meta/config")
    assert cfg_resp.status_code == 200
    assert cfg_resp.json()["enable_3d_buses"] is True
    assert cfg_resp.json()["model_set"] == "original"
    assert "models-original" in cfg_resp.json()["model_manifest_url"]

    live_resp = client.get("/api/live", params={"bbox": "77.4,12.8,77.8,13.1"})
    assert live_resp.status_code == 200
    row = live_resp.json()["buses"][0]
    for required_key in (
        "vehicle_no",
        "route_no",
        "destination",
        "bus_type",
        "model_id",
        "last_update",
    ):
        assert required_key in row

    stats_live = client.get("/api/stats").json()["live"]
    assert stats_live["by_model"]["city-ordinary"] == 2
    assert stats_live["unknown_model_share_pct"] == 50.0


def test_phase6_private_model_hash_and_prod_safety(tmp_path: Path) -> None:
    from dataclasses import replace

    cfg = _make_settings(tmp_path, enable_debug_endpoints=False)
    priv_resolver = BusModelResolver(cfg.bus_models_path, model_set="private")

    # Single default ordinary fallback + evidence-gated rules (no hash randomization)
    m1 = priv_resolver.resolve(BusType.ORDINARY, vehicle_no="KA42F5808")
    m2 = priv_resolver.resolve(BusType.ORDINARY, vehicle_no="KA42F5809")
    assert m1 == "ordinary-bs4" and m2 == "ordinary-bs4"
    assert priv_resolver.resolve(BusType.ORDINARY, vehicle_no="KA57F5808") == "sarige-bs6"
    assert priv_resolver.resolve(BusType.FEEDER, vehicle_no="KA01F1") == "ordinary-bs4"
    assert priv_resolver.resolve(BusType.VAJRA, vehicle_no="KA01F2") == "vajra-volvo"
    assert priv_resolver.resolve(BusType.VAYU_VAJRA, vehicle_no="KA01F3") == "vayuvajra-ev"
    assert priv_resolver.resolve(BusType.ELECTRIC, vehicle_no="KA51AK0583") == "tata-ev"

    # Production mode must refuse private model set at startup
    bad_prod = replace(cfg, env_mode="production", model_set="private")
    try:
        create_app(bad_prod)
        raise AssertionError("Expected RuntimeError when model_set=private in production")
    except RuntimeError as exc:
        assert "private" in str(exc).lower()


def test_phase6_search_normalization_aliases_and_direct_plan(tmp_path: Path) -> None:
    gtfs_dir = tmp_path / "gtfs"
    db_path = tmp_path / "data" / "bmtc.db"
    _write_mini_gtfs(gtfs_dir)
    # Add a follow-up trip on R500CA within the +2h next_departures window (08:15)
    (gtfs_dir / "trips.txt").write_text(
        (gtfs_dir / "trips.txt").read_text(encoding="utf-8")
        + "R500CA,WEEKDAY,T1_NEXT,ITPL,T1_NEXT,0,SH1,0,0\n",
        encoding="utf-8",
    )
    (gtfs_dir / "stop_times.txt").write_text(
        (gtfs_dir / "stop_times.txt").read_text(encoding="utf-8")
        + "T1_NEXT,08:15:00,08:15:00,S1,1,0,1\nT1_NEXT,08:35:00,08:35:00,S3,2,5000,1\n",
        encoding="utf-8",
    )
    build_database(gtfs_dir, db_path)
    cfg = Settings(
        db_path=db_path,
        gtfs_dir=gtfs_dir,
        snapshot_path=tmp_path / "data" / "live_snapshot.json",
        eta_log_path=tmp_path / "data" / "eta_log.db",
        bus_types_path=SHARED_BUS_TYPES,
        helplines_path=SHARED_HELPLINES,
        fares_fallback_path=SHARED_FARES_FALLBACK,
        frontend_dist_dir=tmp_path / "dist_missing",
        live_vehicles_url="http://invalid.local/vehicles.json",
        live_info_url="http://invalid.local/vehicles_info.json",
        live_trip_updates_url="http://invalid.local/trip_updates.json",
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
    )
    app = create_app(cfg)
    client = TestClient(app)

    # Normalized route queries: 500ca / 500 CA / bare 500
    r1 = client.get("/api/search", params={"q": "500ca"})
    assert r1.status_code == 200
    assert any(rt["route_short_name"] == "500-CA" for rt in r1.json()["routes"])

    r2 = client.get("/api/search", params={"q": "500 CA"})
    assert r2.status_code == 200
    assert any(rt["route_short_name"] == "500-CA" for rt in r2.json()["routes"])

    # Alias lookup ('KBS' / 'kbs' -> Majestic Bus Station) & metadata
    r3 = client.get("/api/search", params={"q": "kbs"})
    assert r3.status_code == 200
    stops = r3.json()["stops"]
    assert any("Majestic" in s["stop_name"] for s in stops)
    assert "route_count" in stops[0]

    # Direct buses shortcut between S1 and S3 (R500CA Vajra 08:00->08:20)
    direct = client.get("/api/direct", params={"from": "S1", "to": "S3", "when": "07:50"})
    assert direct.status_code == 200
    djson = direct.json()
    assert djson["count"] >= 1
    assert djson["routes"][0]["route_no"] == "500-CA"
    assert len(djson["routes"][0]["next_departures"]) >= 2

    # Planner sort + AC-only filter + follow-up next_departures chip (08:15)
    plan = client.get(
        "/api/plan",
        params={"from": "S1", "to": "S3", "when": "07:50", "ac_only": "true", "sort": "fastest"},
    )
    assert plan.status_code == 200
    opts = plan.json()["options"]
    assert len(opts) >= 1
    assert opts[0]["legs"][0]["route_no"] == "500-CA"
    assert len(opts[0]["legs"][0]["next_departures"]) >= 1
    assert opts[0]["legs"][0]["next_departures"][0]["depart_time"] == "08:15"


def test_vercel_serverless_live_only_and_ensure_fresh(tmp_path: Path, monkeypatch) -> None:
    from backend.config import load_settings

    # Simulate Vercel serverless environment where data/bmtc.db is absent (gitignored)
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setenv("BMTC_DB_PATH", str(tmp_path / "missing" / "bmtc.db"))
    monkeypatch.setenv("BMTC_SNAPSHOT_PATH", str(tmp_path / "live_snapshot.json"))
    monkeypatch.setenv("BMTC_ETA_LOG_PATH", str(tmp_path / "eta_log.db"))
    monkeypatch.setenv("BMTC_HISTORY_DB_PATH", str(tmp_path / "history.db"))
    monkeypatch.setenv("BMTC_LOG_DIR", str(tmp_path / "logs"))

    cfg = load_settings()
    assert cfg.serverless is True
    assert cfg.enable_poller is False
    assert cfg.env_mode == "production"
    assert cfg.enable_debug_endpoints is False

    # Wire custom poller using mock fetcher (verifies on-demand ensure_fresh without network)
    db_missing = DatabaseStore(cfg.db_path)
    classifier = BusTypeClassifier(cfg.bus_types_path)

    async def fake_fetch(url: str, _timeout: float = 2.0):
        if "vehicles.json" in url:
            return {"t": int(time.time()), "v": [["KA57F9901", "500-CA", 12.9716, 77.5946, 90.0, int(time.time()), "aV", []]]}
        if "vehicles_info.json" in url:
            return {"KA57F9901": {"route": "500-CA", "service": "Vajra"}}
        return {}

    poller = LiveFeedPoller(
        vehicles_url="http://mock/vehicles.json",
        info_url="http://mock/vehicles_info.json",
        snapshot_path=cfg.snapshot_path,
        poll_interval_seconds=10.0,
        timeout_seconds=2.0,
        classifier=classifier,
        db_store=db_missing,
        fetcher=fake_fetch,
    )
    app = create_app(cfg, poller_override=poller)
    client = TestClient(app)

    # Trigger on-demand ensure_fresh explicitly via serverless_poll path by testing helper directly + endpoints
    import asyncio
    assert asyncio.run(poller.ensure_fresh()) is True

    h = client.get("/api/health")
    assert h.status_code in (200, 503)  # poller_override skips poller_alive thread in TestClient; verify db field & live count
    assert h.json()["db"] == "missing_serverless"
    assert h.json()["serverless"] is True
    assert h.json()["live_count"] == 1

    st = client.get("/api/stops")
    assert st.status_code == 200
    assert st.json()["features"] == []

    sr = client.get("/api/search", params={"q": "57F9901"})
    assert sr.status_code == 200
    assert len(sr.json()["vehicles"]) == 1

    lv = client.get("/api/live", params={"bbox": "77.4,12.8,77.8,13.1"})
    assert lv.status_code == 200
    assert lv.json()["count"] == 1
    assert lv.json()["buses"][0]["bus_type"] == "vajra"

    # API entrypoint module imports cleanly
    import importlib
    api_mod = importlib.import_module("api.index")
    assert api_mod.app is not None





