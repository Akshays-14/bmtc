import json
from pathlib import Path

from fastapi.testclient import TestClient

from backend.config import load_settings
from backend.main import app
from backend.models import BusModelResolver, BusType, BusTypeClassifier, looks_like_raw_id

ROOT = Path(__file__).resolve().parents[2]


def test_shared_classifier_fixtures_match_python():
    cfg = load_settings()
    fixtures_path = ROOT / "shared" / "classifier_fixtures.json"
    fixtures = json.loads(fixtures_path.read_text(encoding="utf-8"))
    clf = BusTypeClassifier(cfg.bus_types_path)
    resolver = BusModelResolver(
        cfg.bus_models_path,
        fleet_series_path=ROOT / "shared" / "fleet_series.json",
        ground_truth_csv_path=ROOT / "docs" / "model-ground-truth.csv",
    )

    for fx in fixtures:
        exp = fx["expected"]
        res = clf.classify_detailed(fx["registration"], fx.get("info"), fx.get("flags", ""))
        assert res["service_family"] == exp["service_family"], fx["name"]
        assert res["ac"] == exp["ac"], fx["name"]
        assert res["status"].value == exp["status"], fx["name"]
        assert res["powertrain"] == exp["powertrain"], fx["name"]
        assert res["low_floor"] == exp["low_floor"], fx["name"]
        assert res["type_key"] == exp["type_key"], fx["name"]
        assert res["raw_flags"] == exp["raw_flags"], fx["name"]
        assert res["plate_formatted"] == exp["plate_formatted"], fx["name"]

        model_id, verified, _ = resolver.resolve_with_evidence(
            res["bus_type"], fx.get("info"), fx.get("flags", ""), fx["registration"]
        )
        assert model_id == exp["model"], fx["name"]
        assert verified == exp["model_verified"], fx["name"]


def test_reclaim_registration_series_rules_and_4699_4700_boundary():
    cfg = load_settings()
    resolver = BusModelResolver(
        cfg.bus_models_path,
        fleet_series_path=ROOT / "shared" / "fleet_series.json",
        ground_truth_csv_path=ROOT / "docs" / "model-ground-truth.csv",
    )

    assert resolver.resolve(BusType.ORDINARY, {}, "hb", "KA01AU0001") == "vayuvajra-ev"
    assert resolver.resolve(BusType.ORDINARY, {}, "hb", "KA01AR3914") == "vayuvajra-ev"
    assert resolver.resolve(BusType.ORDINARY, {}, "hb", "KA01AQ9974") == "vayuvajra-ev"
    assert resolver.resolve(BusType.VAJRA, {"ac": True}, "a", "KA51AK0583") == "vayuvajra-ev"
    assert resolver.resolve(BusType.ORDINARY, {}, "hb", "KA51AH1234") == "astra-switch"
    assert resolver.resolve(BusType.ORDINARY, {}, "hb", "KA51AK0583") == "tata-ev"
    assert resolver.resolve(BusType.ORDINARY, {}, "hb", "KA51AJ8594") == "tata-ev"
    assert resolver.resolve(BusType.ORDINARY, {}, "hb", "KA51AL0042") == "tata-ev"
    assert resolver.resolve(BusType.ORDINARY, {"ac": True}, "a", "KA42F9999") == "vajra-volvo"
    assert resolver.resolve(BusType.ORDINARY, {}, "hb", "KA53F0100") == "sarige-bs6"
    assert resolver.resolve(BusType.ORDINARY, {}, "hb", "KA57F4700") == "sarige-bs6"
    assert resolver.resolve(BusType.ORDINARY, {}, "hb", "KA57F4699") == "ordinary-bs4"
    assert resolver.resolve(BusType.ORDINARY, {}, "hb", "KA01F1234") == "ordinary-bs4"

    m1, v1, _ = resolver.resolve_with_evidence(BusType.ORDINARY, {}, "hb", "KA42F1001")
    m2, v2, _ = resolver.resolve_with_evidence(BusType.ORDINARY, {}, "hb", "KA42F1002")
    assert m1 == "sarige-bs6" and m2 == "sarige-bs6"
    assert v1 is False and v2 is False

    assert resolver.resolve(BusType.ORDINARY, {"ac": True}, "a", "UNKNOWN") == "vajra-volvo"
    assert resolver.resolve(BusType.ORDINARY, {}, "", "UNKNOWN") == "sarige-bs6"


def test_bus_detail_also_on_route_and_workings_no_raw_ids():
    client = TestClient(app)
    live = client.get("/api/live?bbox=77.3,12.7,77.9,13.3")
    assert live.status_code == 200
    buses = live.json().get("buses", [])
    if not buses:
        return
    sample = next((b for b in buses if b.get("route_id")), buses[0])
    r = client.get(f"/api/bus/{sample['vehicle_no']}")
    assert r.status_code == 200
    data = r.json()
    b = data["bus"]
    assert "plate_formatted" in b and b["plate_formatted"]
    assert "powertrain" in b
    assert "also_on_route" in data and isinstance(data["also_on_route"], list)
    assert "workings_on_service" in data and isinstance(data["workings_on_service"], list)
    for w in data["workings_on_service"]:
        assert not looks_like_raw_id(w["variant_name"]), w
    assert looks_like_raw_id("LChTjTRr") is True
    assert looks_like_raw_id("BMTC:2a862777137d") is True
    assert looks_like_raw_id("Kyalasanahalli") is False
