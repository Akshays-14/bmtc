"""Post-deploy smoke test checking HTML, health/proxy, live buses, named search/route, and zero raw-ID leaks."""

from __future__ import annotations

import argparse
import re
import sys
import httpx

RAW_ID_RE = re.compile(
    r"^(?:BMTC:[0-9a-fA-F]{6,}(?:~\d+)?|c:|[A-Za-z][A-Za-z0-9_-]*:[0-9a-fA-F]{8,}|B\d{3,}|[0-9a-fA-F]{12,})$"
)


def scan_for_id_leaks(obj: object, path: str = "") -> list[str]:
    leaks: list[str] = []
    safe_keys = {
        "stop_id",
        "route_id",
        "trip_id",
        "shape_id",
        "db_build_hash",
        "model_id",
        "vehicle_no",
        "id",
    }
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in safe_keys:
                continue
            leaks.extend(scan_for_id_leaks(v, f"{path}.{k}" if path else k))
    elif isinstance(obj, list):
        for idx, item in enumerate(obj[:50]):
            leaks.extend(scan_for_id_leaks(item, f"{path}[{idx}]"))
    elif isinstance(obj, str):
        s = obj.strip()
        if s and RAW_ID_RE.match(s):
            leaks.append(f"{path}={s}")
    return leaks


def main() -> int:
    parser = argparse.ArgumentParser(description="Smoke-test deployed BMTC Live server")
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--frontend-url", default="")
    args = parser.parse_args()
    base = args.base_url.rstrip("/")
    fe_base = (args.frontend_url or args.base_url).rstrip("/")

    checks: list[tuple[str, bool, str]] = []
    with httpx.Client(timeout=12.0, follow_redirects=True) as client:
        # 1. HTML loads
        try:
            r = client.get(f"{fe_base}/")
            ok = r.status_code == 200 and "<div id=\"map\"" in r.text and "BMTC" in r.text
            checks.append(("HTML shell", ok, f"status={r.status_code} len={len(r.text)}"))
        except Exception as exc:
            checks.append(("HTML shell", False, str(exc)))

        # 2. /api/health & /api/version
        db_ok = False
        try:
            r = client.get(f"{base}/api/health")
            h = r.json()
            db_ok = h.get("db") == "ok"
            ok = r.status_code in (200, 503) and "live_count" in h
            checks.append(("/api/health", ok, f"status={r.status_code} db={h.get('db')} src={h.get('live_source')} count={h.get('live_count')}"))
        except Exception as exc:
            checks.append(("/api/health", False, str(exc)))

        try:
            r = client.get(f"{base}/api/version")
            v = r.json()
            ok = r.status_code == 200 and "db_available" in v
            checks.append(("/api/version", ok, f"status={r.status_code} db_available={v.get('db_available')} hash={v.get('db_build_hash')}"))
        except Exception as exc:
            checks.append(("/api/version", False, str(exc)))

        # 3. /api/live (or fallback /api/live-proxy)
        try:
            r = client.get(f"{base}/api/live", params={"bbox": "77.35,12.75,77.85,13.20"})
            if r.status_code >= 500 or not r.text.startswith("{"):
                r = client.get(f"{fe_base}/api/live-proxy", params={"bbox": "77.35,12.75,77.85,13.20"})
            l = r.json()
            leaks = scan_for_id_leaks(l, "live")
            ok = (
                r.status_code == 200
                and isinstance(l.get("buses"), list)
                and int(l.get("count", 0)) > 0
                and len(leaks) == 0
            )
            checks.append(
                (
                    "/api/live",
                    ok,
                    f"status={r.status_code} count={l.get('count')} stale={l.get('stale')} source={l.get('source')} leaks={leaks[:3]}",
                )
            )
        except Exception as exc:
            checks.append(("/api/live", False, str(exc)))

        # Only run full static DB checks if DB is attached
        stop_a = stop_b = route_id = None
        if db_ok:
            try:
                r = client.get(f"{base}/api/search", params={"q": "Majestic"})
                s = r.json()
                r2 = client.get(f"{base}/api/search", params={"q": "500"})
                s2 = r2.json()
                leaks = scan_for_id_leaks(s, "search1") + scan_for_id_leaks(s2, "search2")
                ok = (
                    r.status_code == 200
                    and len(s.get("stops", [])) >= 1
                    and len(s2.get("routes", [])) >= 1
                    and not leaks
                )
                if s.get("stops"):
                    stop_a = s["stops"][0]["stop_id"]
                if s2.get("routes"):
                    route_id = s2["routes"][0]["route_id"]
                checks.append(("/api/search", ok, f"status={r.status_code} stops={len(s.get('stops', []))} routes={len(s2.get('routes', []))} leaks={leaks[:2]}"))
            except Exception as exc:
                checks.append(("/api/search", False, str(exc)))

            if route_id:
                try:
                    r = client.get(f"{base}/api/route/{route_id}")
                    rd = r.json()
                    leaks = scan_for_id_leaks(rd, "route")
                    rname = rd.get("route_short_name") or (rd.get("route") or {}).get("route_short_name", "")
                    ok = r.status_code == 200 and bool(rname) and not leaks
                    checks.append(("/api/route", ok, f"status={r.status_code} name={rname} leaks={leaks[:2]}"))
                except Exception as exc:
                    checks.append(("/api/route", False, str(exc)))

            try:
                frm = stop_a or "12.9767,77.5713"
                to = "12.9177,77.6238"
                r = client.get(f"{base}/api/plan", params={"from": frm, "to": to, "when": "09:30"})
                p = r.json()
                leaks = scan_for_id_leaks(p, "plan")
                ok = r.status_code == 200 and len(p.get("options", [])) >= 1 and not leaks
                checks.append(("/api/plan", ok, f"status={r.status_code} options={len(p.get('options', []))} elapsed_ms={p.get('elapsed_ms')} leaks={leaks[:2]}"))
            except Exception as exc:
                checks.append(("/api/plan", False, str(exc)))

            try:
                frm = stop_a or "5zunAhWl"
                to = stop_b or "station:silkboard"
                r = client.get(f"{base}/api/fare", params={"from_stop": frm, "to_stop": to, "service": "ordinary"})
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
