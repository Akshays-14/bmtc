"""30 blind search queries + 'hebbl cross' regression evaluation against full data/bmtc.db."""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient  # noqa: E402
from backend.config import load_settings  # noqa: E402
from backend.main import create_app  # noqa: E402

# 30 blind queries written independently across typos, mixed EN/KN, bad spacing,
# aliases, route numbers, partial vehicles, and the explicit 'hebbl cross' regression case.
BLIND_QUERIES: list[tuple[str, str, list[str]]] = [
    ("hebbl cross", "stop", ["hebbala"]),
    ("majestc", "stop", ["kempegowda", "majestic"]),
    ("shivajinagr", "stop", ["shivajinagar"]),
    ("silkboard", "stop", ["silk board"]),
    ("marthalli", "stop", ["marathahalli"]),
    ("kormangla", "stop", ["koramangala"]),
    ("indranagar", "stop", ["indiranagar"]),
    ("banashankri", "stop", ["banashankari"]),
    ("yeshwantpur", "stop", ["yeshwanthpur", "yeshwanthapura"]),
    ("elec city", "stop", ["electronic city"]),
    ("white field", "stop", ["whitefield", "itpl"]),
    ("tin factry", "stop", ["tin factory"]),
    ("k r purm", "stop", ["krishnarajapura", "k r puram", "kr pura"]),
    ("jayanagr 4 block", "stop", ["jayanagar 4", "jayanagar 6"]),
    ("mekhri circl", "stop", ["mekhri"]),
    ("kempegowda bus", "stop", ["kempegowda"]),
    ("ಮೆಜೆಸ್ಟಿಕ್", "stop", ["kempegowda", "ಮೆಜೆಸ್ಟಿಕ್"]),
    ("ಹೆಬ್ಬಾಳ", "stop", ["hebbala", "ಹೆಬ್ಬಾಳ"]),
    ("ಶಿವಾಜಿನಗರ", "stop", ["shivajinagar", "ಶಿವಾಜಿನಗರ"]),
    ("ಮಾರತಹಳ್ಳಿ", "stop", ["marathahalli", "ಮಾರತಹಳ್ಳಿ"]),
    ("ಬನಶಂಕರಿ", "stop", ["banashankari", "ಬನಶಂಕರಿ"]),
    ("ಕೆ ಆರ್ ಮಾರ್ಕೆಟ್", "stop", ["k r market", "krishnarajendra", "ಕೆ.ಆರ್", "ಮಾರುಕಟ್ಟೆ"]),
    ("v335e", "route", ["335-e", "335e", "v-335e"]),
    ("kia 9", "route", ["kia-9"]),
    ("mf14", "route", ["mf-14", "mf14"]),
    ("201 r", "route", ["201-r", "201r"]),
    ("g 4", "route", ["g-4"]),
    ("500d", "route", ["500-d", "500d"]),
    ("365j", "route", ["365-j", "365j"]),
    ("401k", "route", ["401-k", "401k"]),
]


def main() -> int:
    cfg = load_settings()
    if not cfg.db_path.exists():
        print("bmtc.db missing")
        return 1

    app = create_app(cfg)
    latencies: list[float] = []
    top1_hits = 0
    top5_hits = 0
    misses: list[str] = []

    with TestClient(app) as client:
        # Also test 2 real partial vehicle queries from loaded poller
        snap = client.get("/api/live?bbox=77.3,12.7,77.9,13.3").json()
        vehs = snap.get("buses") or []
        queries = list(BLIND_QUERIES)
        if len(vehs) > 5:
            v1 = str(vehs[5]["vehicle_no"])
            queries[29] = (v1[-6:], "vehicle", [v1.lower()])
        queries[28] = (str(vehs[0]["vehicle_no"]), "vehicle", [str(vehs[0]["vehicle_no"]).lower()]) if vehs else queries[28]

        for q, kind, expected in queries:
            t0 = time.perf_counter()
            r = client.get("/api/search", params={"q": q, "limit": 8})
            dt_ms = (time.perf_counter() - t0) * 1000.0
            latencies.append(dt_ms)
            data = r.json()

            if kind == "stop":
                cands = [
                    (f"{s.get('stop_name', '')} {s.get('stop_name_kn') or ''}").lower()
                    for s in data.get("stops", [])
                ]
            elif kind == "route":
                cands = [
                    (f"{rt.get('route_short_name', '')} {rt.get('route_long_name', '')}").lower()
                    for rt in data.get("routes", [])
                ]
            else:
                cands = [str(v.get("vehicle_no", "")).lower() for v in data.get("vehicles", [])]

            hit1 = bool(cands) and any(exp in cands[0] for exp in expected)
            hit5 = any(any(exp in cand for exp in expected) for cand in cands[:5])
            if hit1:
                top1_hits += 1
            if hit5:
                top5_hits += 1
            else:
                misses.append(f"{q} ({kind}) -> top={cands[:2]}")

    latencies.sort()
    p50 = latencies[len(latencies) // 2]
    p95 = latencies[min(len(latencies) - 1, int(len(latencies) * 0.95))]
    total = len(BLIND_QUERIES)
    print(f"Blind Search Eval (n={total}): Top-1={top1_hits}/{total} ({top1_hits/total*100:.1f}%) | Top-5={top5_hits}/{total} ({top5_hits/total*100:.1f}%) | p50={p50:.1f}ms p95={p95:.1f}ms")
    if misses:
        print("Misses:", misses)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
