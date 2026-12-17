"""Post-deploy smoke test checking health, live buses, search, plan, and fare."""

from __future__ import annotations

import argparse
import sys
import httpx


def main() -> int:
    parser = argparse.ArgumentParser(description="Smoke-test deployed BMTC Live server")
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    args = parser.parse_args()
    base = args.base_url.rstrip("/")

    checks: list[tuple[str, bool, str]] = []
    with httpx.Client(base_url=base, timeout=12.0, follow_redirects=True) as client:
        # 1. /api/health
        try:
            r = client.get("/api/health")
            h = r.json()
            ok = r.status_code == 200 and h.get("db") == "ok" and bool(h.get("poller_alive"))
            checks.append(("/api/health", ok, f"status={r.status_code} db={h.get('db')} src={h.get('live_source')} count={h.get('live_count')}"))
        except Exception as exc:
            checks.append(("/api/health", False, str(exc)))

        # 2. /api/live
        try:
            r = client.get("/api/live", params={"bbox": "77.50,12.90,77.70,13.05"})
            l = r.json()
            ok = r.status_code == 200 and "buses" in l and "source" in l
            checks.append(("/api/live", ok, f"status={r.status_code} count={l.get('count')} stale={l.get('stale')} source={l.get('source')}"))
        except Exception as exc:
            checks.append(("/api/live", False, str(exc)))

        # 3. /api/search
        stop_a = stop_b = None
        try:
            r = client.get("/api/search", params={"q": "Majestic"})
            s = r.json()
            r2 = client.get("/api/search", params={"q": "Silk Board"})
            s2 = r2.json()
            ok = r.status_code == 200 and len(s.get("stops", [])) >= 1 and len(s2.get("stops", [])) >= 1
            if ok:
                stop_a = s["stops"][0]["stop_id"]
                stop_b = s2["stops"][0]["stop_id"]
            checks.append(("/api/search", ok, f"status={r.status_code} stops={len(s.get('stops', []))} routes={len(s.get('routes', []))}"))
        except Exception as exc:
            checks.append(("/api/search", False, str(exc)))

        # 4. /api/plan
        try:
            frm = stop_a or "12.9767,77.5713"
            to = stop_b or "12.9177,77.6238"
            r = client.get("/api/plan", params={"from": frm, "to": to, "when": "09:30"})
            p = r.json()
            ok = r.status_code == 200 and len(p.get("options", [])) >= 1
            checks.append(("/api/plan", ok, f"status={r.status_code} options={len(p.get('options', []))} elapsed_ms={p.get('elapsed_ms')}"))
        except Exception as exc:
            checks.append(("/api/plan", False, str(exc)))

        # 5. /api/fare
        try:
            frm = stop_a or "5zunAhWl"
            to = stop_b or "station:silkboard"
            r = client.get("/api/fare", params={"from_stop": frm, "to_stop": to, "service": "ordinary"})
            f = r.json()
            ok = r.status_code == 200 and float(f.get("price", 0)) > 0
            checks.append(("/api/fare", ok, f"status={r.status_code} price={f.get('price')} source={f.get('source')}"))
        except Exception as exc:
            checks.append(("/api/fare", False, str(exc)))

    failed = 0
    for name, ok, detail in checks:
        tag = "PASS" if ok else "FAIL"
        if not ok:
            failed += 1
        print(f"[{tag}] {name:12s} | {detail}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
