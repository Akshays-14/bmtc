import time
import statistics
from datetime import datetime, timezone, timedelta

from fastapi.testclient import TestClient

from backend.main import app

_IST = timezone(timedelta(hours=5, minutes=30))

CORRIDORS_30 = [
    ("Kempegowda Bus Station(Majestic/KBS)", "Whitefield"),
    ("Hebbala", "Central Silk Board"),
    ("K.R.Market (Kalasipalya)", "Electronic City"),
    ("Banashankari Bus Station", "Yeshwanthapura Bus Station"),
    ("Marathahalli", "Kempegowda Bus Station(Majestic/KBS)"),
    ("Koramangala", "Indiranagar"),
    ("Yelahanka", "Jayanagar 4th Block"),
    ("Shivajinagara Bus Station", "BTM Layout"),
    ("Rajajinagar", "HSR Layout"),
    ("Kengeri Bus Stand", "M.G.Road"),
    ("Tin Factory", "K.R.Puram"),
    ("Domlur", "Mekhri Circle"),
    ("Vijayanagar", "Indiranagar"),
    ("Basavanagudi", "Malleshwaram"),
    ("Bommanahalli", "Hebbal"),
    ("Peenya", "Silk Board"),
    ("ITPL", "Kempegowda Bus Station(Majestic/KBS)"),
    ("HSR Layout", "Whitefield"),
    ("Jayanagar", "Yelahanka"),
    ("Ulsoor", "Banashankari"),
    ("Magadi Road", "Domlur"),
    ("Banaswadi", "Kengeri"),
    ("Sarjapur", "Majestic"),
    ("Bannerghatta", "Shivajinagar"),
    ("Attibele", "Central Silk Board"),
    ("Nelamangala", "Yeshwanthapura"),
    ("Hoskote", "KR Market"),
    ("Devanahalli", "Hebbal"),
    ("KIAL", "Kempegowda Bus Station(Majestic/KBS)"),
    ("Chandapura", "Madiwala"),
]


def test_30_corridor_pairs_and_backups():
    with TestClient(app) as client:
        when_dt = datetime(2026, 12, 18, 9, 30, 0, tzinfo=_IST)
        db = app.state.db_store
        planner = app.state.planner
        poller = app.state.poller

        latencies = []
        passed = 0
        backup_hits = 0

        for from_q, to_q in CORRIDORS_30:
            sr1 = db.search(from_q, limit=1).get("stops", [])
            sr2 = db.search(to_q, limit=1).get("stops", [])
            if not sr1 or not sr2:
                continue
            t0 = time.perf_counter()
            res = planner.plan(
                from_ref=sr1[0]["stop_id"],
                to_ref=sr2[0]["stop_id"],
                when_dt=when_dt,
                live_poller=poller,
                max_results=6,
            )
            latencies.append((time.perf_counter() - t0) * 1000.0)
            opts = res.get("options", [])
            if opts:
                passed += 1
                o0 = opts[0]
                assert "fare" in o0 and o0["fare"]["price"] >= 0
                assert "backups" in o0
                if o0["backups"]:
                    backup_hits += 1
                for leg in o0["legs"]:
                    assert "reliability_hint" in leg
                    assert len(leg.get("next_departures", [])) <= 3

        assert passed >= 25, f"Expected >=25/30 planned corridors, got {passed}"
        assert backup_hits >= 15, f"Expected missed-bus backups on busy corridors, got {backup_hits}"
        p95 = sorted(latencies)[int(0.95 * (len(latencies) - 1))]
        assert p95 < 400.0, f"p95 {p95:.1f}ms exceeded 400ms"
