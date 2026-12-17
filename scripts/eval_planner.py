"""32-corridor planner quality audit: travel time, wait caps, transfer geometry, fares, and p50/p95."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import time
from pathlib import Path

from backend.db import DatabaseStore, haversine_m
from backend.models import BusTypeClassifier
from backend.planner import JourneyPlanner

ROOT = Path(__file__).resolve().parents[1]
_IST = timezone(timedelta(hours=5, minutes=30))

CORRIDORS: list[tuple[str, str]] = [
    ("Majestic", "KIA"),
    ("KIA", "Majestic"),
    ("Silk Board", "Hebbal"),
    ("Hebbal", "Silk Board"),
    ("Whitefield", "Majestic"),
    ("Majestic", "Whitefield"),
    ("Electronic City", "Majestic"),
    ("Majestic", "Electronic City"),
    ("KR Market", "Banashankari"),
    ("Banashankari", "KR Market"),
    ("Yeshwanthpur", "Silk Board"),
    ("Silk Board", "Yeshwanthpur"),
    ("Shivajinagar", "Marathahalli"),
    ("Marathahalli", "Shivajinagar"),
    ("Yelahanka", "Indiranagar"),
    ("Indiranagar", "Yelahanka"),
    ("Kengeri", "Koramangala"),
    ("Koramangala", "Kengeri"),
    ("Domlur", "Vijayanagar"),
    ("Vijayanagar", "Domlur"),
    ("Shanthinagar", "ITPL"),
    ("ITPL", "Shanthinagar"),
    ("Jayanagar", "Tin Factory"),
    ("Tin Factory", "Jayanagar"),
    ("Majestic", "Silk Board"),
    ("Silk Board", "Electronic City"),
    ("Hebbal", "Yelahanka"),
    ("Banashankari", "Electronic City"),
    ("KR Market", "Whitefield"),
    ("Yeshwanthpur", "Airport"),
    ("12.9716,77.5946", "Silk Board"),
    ("Majestic", "12.9279,77.6271"),
]


def _hhmm_to_min(hhmm: str) -> int:
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


def main() -> None:
    db = DatabaseStore(
        ROOT / "data" / "bmtc.db",
        fares_fallback_path=ROOT / "shared" / "fares_fallback.json",
        aliases_path=ROOT / "docs" / "aliases.json",
    )
    classifier = BusTypeClassifier(ROOT / "shared" / "bus_types.json")
    planner = JourneyPlanner(db, classifier)
    planner.ensure_loaded()

    when_dt = datetime(2026, 12, 14, 9, 30, tzinfo=_IST)
    times_ms: list[float] = []
    passed = 0
    failures: list[str] = []

    for frm, to in CORRIDORS:
        t0 = time.perf_counter()
        res = planner.plan(frm, to, when_dt=when_dt)
        dt_ms = (time.perf_counter() - t0) * 1000.0
        times_ms.append(dt_ms)

        opts = res.get("options") or []
        if not opts:
            failures.append(f"{frm} -> {to}: 0 options")
            continue

        o0 = opts[0]
        f_pt = res["from"]
        t_pt = res["to"]
        straight_km = haversine_m(f_pt["lat"], f_pt["lon"], t_pt["lat"], t_pt["lon"]) / 1000.0
        dur_h = max(1 / 60, o0["duration_min"] / 60.0)
        implied_kmh = straight_km / dur_h

        issues = []
        if implied_kmh > 70.0 or o0["duration_min"] > 240:
            issues.append(f"speed={implied_kmh:.1f}km/h dur={o0['duration_min']}m")
        if not o0.get("fare") or float(o0["fare"].get("price", 0)) <= 0:
            issues.append("missing_fare")
        legs = o0.get("legs") or []
        if len(legs) == 2:
            d1 = _hhmm_to_min(legs[0]["arrive_time"])
            d2 = _hhmm_to_min(legs[1]["depart_time"])
            if d2 < d1:
                d2 += 1440
            wait_min = d2 - d1
            if wait_min > 32 or wait_min < 0:
                issues.append(f"bad_transfer_wait={wait_min}m")
            b1 = legs[0]["alight_stop"]
            b2 = legs[1]["board_stop"]
            link_m = haversine_m(b1["lat"], b1["lon"], b2["lat"], b2["lon"])
            if link_m > 650:
                issues.append(f"bad_transfer_link={link_m:.0f}m")

        if issues:
            failures.append(f"{frm} -> {to}: {', '.join(issues)}")
        else:
            passed += 1

    s = sorted(times_ms)
    print(f"Planner Evaluation ({len(CORRIDORS)} corridors): {passed}/{len(CORRIDORS)} PASSED")
    print(f"Latency: p50={s[len(s)//2]:.1f}ms | p95={s[int(0.95*(len(s)-1))]:.1f}ms | max={s[-1]:.1f}ms")
    if failures:
        print("Failures:", failures)


if __name__ == "__main__":
    main()
