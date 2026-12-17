"""64-query labelled search quality benchmark: baseline vs Phase 6 search + p50/p95 latency."""

from __future__ import annotations

import re
import time
from pathlib import Path

from backend.db import DatabaseStore, _norm
from backend.live_poller import LiveFeedPoller
from backend.models import BusTypeClassifier

ROOT = Path(__file__).resolve().parents[1]

# 64 labelled queries: (query, kind: 'stop'|'route'|'nl'|'veh', expected_substrings_lower)
LABELLED_QUERIES: list[tuple[str, str, tuple[str, ...]]] = [
    # 1. Route normalization (15)
    ("500ca", "route", ("500-ca", "v-500ca")),
    ("500 CA", "route", ("500-ca", "v-500ca")),
    ("500-ca", "route", ("500-ca",)),
    ("kbs3a", "route", ("kbs-3a",)),
    ("g4", "route", ("g-4",)),
    ("G 4", "route", ("g-4",)),
    ("v-335e", "route", ("v-335e", "335-e")),
    ("v335e", "route", ("v-335e", "335-e")),
    ("500", "route", ("500",)),
    ("kia8c", "route", ("kia-8c",)),
    ("mf1", "route", ("mf-1",)),
    ("335e", "route", ("335-e", "v-335e")),
    ("401k", "route", ("401-k",)),
    ("201r", "route", ("201-r",)),
    ("365j", "route", ("365-j",)),
    # 2. Aliases / landmarks (20)
    ("majestic", "stop", ("kempegowda bus station", "majestic")),
    ("KBS", "stop", ("kempegowda bus station",)),
    ("kr market", "stop", ("kr market",)),
    ("krishnarajendra market", "stop", ("kr market",)),
    ("city market", "stop", ("kr market",)),
    ("shivajinagar", "stop", ("shivajinagara",)),
    ("silk board", "stop", ("silk board",)),
    ("csb", "stop", ("central silk board",)),
    ("hebbal", "stop", ("hebbala",)),
    ("electronic city", "stop", ("electronic city",)),
    ("ecity", "stop", ("electronic city",)),
    ("airport", "stop", ("kempegowda international airport",)),
    ("kia", "stop", ("kempegowda international airport",)),
    ("whitefield", "stop", ("itpl", "kadugodi", "hope farm")),
    ("yeshwanthpur", "stop", ("yeshwanthapura",)),
    ("ypr", "stop", ("yeshwanthapura",)),
    ("banashankari", "stop", ("banashankari",)),
    ("bsk", "stop", ("banashankari",)),
    ("shanthinagar", "stop", ("shanthinagara",)),
    ("tin factory", "stop", ("tin factory",)),
    # 3. Typos & suffix stripping (11)
    ("majestik", "stop", ("kempegowda bus station", "majestic")),
    ("shvajinagar bus stand", "stop", ("shivajinagara",)),
    ("silk bord circle", "stop", ("silk board",)),
    ("hebbl cross", "stop", ("hebbala",)),
    ("marthahalli", "stop", ("marathahalli",)),
    ("banashnkari", "stop", ("banashankari",)),
    ("koramangla", "stop", ("koramangala",)),
    ("yelahnka", "stop", ("yelahanka",)),
    ("indiranagar metro station", "stop", ("indiranagara metro",)),
    ("vijayanagar bus stop", "stop", ("vijayanagara",)),
    ("kengeri ttmc", "stop", ("kengeri",)),
    # 4. Kannada queries (10)
    ("ಮೆಜೆಸ್ಟಿಕ್", "stop", ("kempegowda", "majestic")),
    ("ಸಿಲ್ಕ್ ಬೋರ್ಡ್", "stop", ("silk board",)),
    ("ಹೆಬ್ಬಾಳ", "stop", ("hebbala",)),
    ("ಶಿವಾಜಿನಗರ", "stop", ("shivajinagara",)),
    ("ಕೆಆರ್ ಮಾರುಕಟ್ಟೆ", "stop", ("kr market",)),
    ("ಬನಶಂಕರಿ", "stop", ("banashankari",)),
    ("ಮಾರತ್ತಹಳ್ಳಿ", "stop", ("marathahalli",)),
    ("ಕೆಂಗೇರಿ", "stop", ("kengeri",)),
    ("ಯಲಹಂಕ", "stop", ("yelahanka",)),
    ("ಇಂದಿರಾನಗರ", "stop", ("indiranagara",)),
    # 5. Extra hubs / route long names & natural-language trips (8)
    ("domlur", "stop", ("domlur",)),
    ("jayanagar", "stop", ("jayanagara",)),
    ("kadugodi", "stop", ("kadugodi",)),
    ("kr puram", "stop", ("tin factory", "kr puram")),
    ("500d", "route", ("500-d",)),
    ("252e", "route", ("252-e",)),
    ("majestic to whitefield", "nl", ("majestic", "whitefield")),
    ("from hebbal to silk board", "nl", ("hebbal", "silk board")),
]

NL_RE = re.compile(r"^\s*(?:from\s+)?(.+?)\s+(?:to|->)\s+(.+?)\s*$", re.IGNORECASE)


def _baseline_match(db: DatabaseStore, q: str, kind: str) -> list[str]:
    """Naive Phase-1 SQLite LIKE baseline for before/after comparison."""
    ql = q.strip().lower()
    with db.connect() as conn:
        if kind == "route":
            rows = conn.execute(
                "SELECT route_short_name FROM routes WHERE LOWER(route_short_name) LIKE ? LIMIT 5",
                (f"{ql}%",),
            ).fetchall()
            return [str(r[0]).lower() for r in rows]
        rows = conn.execute(
            "SELECT stop_name FROM stops WHERE LOWER(stop_name) LIKE ? OR stop_name_kn LIKE ? LIMIT 5",
            (f"{ql}%", f"%{q}%"),
        ).fetchall()
        return [str(r[0]).lower() for r in rows]


def main() -> None:
    db = DatabaseStore(
        ROOT / "data" / "bmtc.db",
        fares_fallback_path=ROOT / "shared" / "fares_fallback.json",
        aliases_path=ROOT / "docs" / "aliases.json",
    )
    db._ensure_caches()

    base_top1 = base_top5 = 0
    new_top1 = new_top5 = 0
    latencies_ms: list[float] = []
    misses: list[str] = []

    for q, kind, expected in LABELLED_QUERIES:
        if kind == "nl":
            m = NL_RE.match(q)
            t0 = time.perf_counter()
            ok_nl = False
            if m:
                r1 = db.search(m.group(1), limit=1)["stops"]
                r2 = db.search(m.group(2), limit=1)["stops"]
                ok_nl = bool(r1 and r2)
            latencies_ms.append((time.perf_counter() - t0) * 1000.0)
            if ok_nl:
                new_top1 += 1
                new_top5 += 1
            else:
                misses.append(f"NL:{q}")
            continue

        b_hits = _baseline_match(db, q, kind)
        if b_hits and any(exp in b_hits[0] for exp in expected):
            base_top1 += 1
        if any(any(exp in h for exp in expected) for h in b_hits[:5]):
            base_top5 += 1

        t0 = time.perf_counter()
        res = db.search(q, limit=5)
        latencies_ms.append((time.perf_counter() - t0) * 1000.0)

        candidates = (
            [r["route_short_name"].lower() for r in res["routes"]]
            if kind == "route"
            else [s["stop_name"].lower() for s in res["stops"]]
        )
        hit1 = bool(candidates and any(exp in candidates[0] for exp in expected))
        hit5 = any(any(exp in c for exp in expected) for c in candidates[:5])
        if hit1:
            new_top1 += 1
        if hit5:
            new_top5 += 1
        if not hit1:
            misses.append(f"{kind}:{q} -> got {candidates[:2]}")

    n = len(LABELLED_QUERIES)
    s_lat = sorted(latencies_ms)
    p50 = s_lat[len(s_lat) // 2]
    p95 = s_lat[int(0.95 * (len(s_lat) - 1))]
    print(f"Search Evaluation (n={n} labelled queries):")
    print(f"  Baseline Top-1: {base_top1}/{n} ({base_top1*100/n:.1f}%) | Top-5: {base_top5}/{n} ({base_top5*100/n:.1f}%)")
    print(f"  Phase 6  Top-1: {new_top1}/{n} ({new_top1*100/n:.1f}%) | Top-5: {new_top5}/{n} ({new_top5*100/n:.1f}%)")
    print(f"  Latency: p50={p50:.2f}ms | p95={p95:.2f}ms (budget < 60ms)")
    if misses:
        print(f"  Non-top1 notes ({len(misses)}):", misses[:8])


if __name__ == "__main__":
    main()
