"""End-to-end verification script for local dev or deployed Vercel URLs."""

from __future__ import annotations

import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

HEX_ID_RE = re.compile(r"^(?:[A-Za-z][A-Za-z0-9_-]*:[0-9a-fA-F]{6,}(?:~\d+)?|[0-9a-fA-F]{10,}|BMTC-API:.*|B\d{3,})$")
BASE62_ID_RE = re.compile(r"^[A-Za-z0-9]{8}$")

CORRIDOR_QUERIES = [
    ("Kempegowda Bus Station", "Kadugodi", "09:00"),
    ("Kempegowda Bus Station", "Banashankari", "09:15"),
    ("Hebbala", "Central Silk Board", "09:30"),
    ("Yelahanka Old Town", "Shivajinagara Bus Station", "09:45"),
    ("K R Market", "Electronic City", "10:00"),
]

MODELS = [
    "ordinary-bs4.glb",
    "sarige-bs6.glb",
    "vajra-volvo.glb",
    "vayuvajra-ev.glb",
    "tata-ev.glb",
    "astra-switch.glb",
]


def _looks_like_raw_id(val: Any) -> bool:
    if not isinstance(val, str):
        return False
    s = val.strip()
    if not s:
        return False
    if s.startswith("c:") or s.startswith("BMTC:"):
        return True
    if HEX_ID_RE.match(s):
        return True
    if BASE62_ID_RE.match(s):
        has_u = any("A" <= c <= "Z" for c in s)
        has_l = any("a" <= c <= "z" for c in s)
        has_d = any("0" <= c <= "9" for c in s)
        trans = sum(1 for a, b in zip(s, s[1:]) if "a" <= a <= "z" and "A" <= b <= "Z")
        up_cnt = sum(1 for c in s if "A" <= c <= "Z")
        if (has_u and has_l and has_d) or (has_u and has_l and trans >= 1 and up_cnt >= 2):
            return True
    return False


def _scan_names(obj: Any, path: str, out: list[str]) -> None:
    check_keys = {
        "route_no",
        "route_short_name",
        "route_long_name",
        "destination",
        "stop_name",
        "next_stop_name",
        "headsign",
    }
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in check_keys and _looks_like_raw_id(v):
                out.append(f"{path}.{k}={v!r}")
            else:
                _scan_names(v, f"{path}.{k}", out)
    elif isinstance(obj, list):
        for i, item in enumerate(obj):
            _scan_names(item, f"{path}[{i}]", out)


def _fetch(url: str, timeout: float = 20.0) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, headers={"Accept-Encoding": "gzip", "User-Agent": "bmtc-check-deploy/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            hdrs = {k.lower(): v for k, v in resp.headers.items()}
            raw = resp.read()
            if hdrs.get("content-encoding") == "gzip":
                import gzip
                raw = gzip.decompress(raw)
            return resp.status, hdrs, raw
    except urllib.error.HTTPError as err:
        return err.code, {}, err.read()


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: python scripts/check_deploy.py <base_url>")
        return 2
    base = sys.argv[1].rstrip("/")
    failures: list[str] = []
    leaks: list[str] = []

    def check(name: str, ok: bool, detail: str) -> None:
        tag = "PASS" if ok else "FAIL"
        print(f"[{tag}] {name}: {detail}")
        if not ok:
            failures.append(f"{name}: {detail}")

    # 1. HTML shell
    st, _, html = _fetch(f"{base}/")
    check("HTML Shell", st == 200 and b"<!doctype html" in html.lower(), f"HTTP {st}, {len(html)} B")

    # 2. /api/health + /api/version
    st_h, _, raw_h = _fetch(f"{base}/api/health")
    h_json = json.loads(raw_h) if st_h == 200 else {}
    check("/api/health", st_h == 200 and h_json.get("db") in ("ok", "static_bundle"), f"HTTP {st_h} db={h_json.get('db')} live={h_json.get('live_count')}")

    st_v, _, raw_v = _fetch(f"{base}/api/version")
    v_json = json.loads(raw_v) if st_v == 200 else {}
    check("/api/version", st_v == 200 and v_json.get("db_available") is True, f"HTTP {st_v} db_available={v_json.get('db_available')} hash={v_json.get('db_build_hash')}")

    # 3. /api/live
    st_l, hdr_l, raw_l = _fetch(f"{base}/api/live?bbox=77.3,12.7,77.9,13.3")
    l_json = json.loads(raw_l) if st_l == 200 else {}
    _scan_names(l_json, "live", leaks)
    check(
        "/api/live",
        st_l == 200 and int(l_json.get("count", 0)) > 0,
        f"HTTP {st_l} count={l_json.get('count')} total={l_json.get('total_count')} source={l_json.get('source')} cc={hdr_l.get('cache-control', '')}",
    )

    # 4. /api/search + /api/route/*
    st_s, _, raw_s = _fetch(f"{base}/api/search?q=Kempegowda")
    s_json = json.loads(raw_s) if st_s == 200 else {}
    _scan_names(s_json, "search", leaks)
    check("/api/search", st_s == 200 and len(s_json.get("stops", [])) > 0 and len(s_json.get("routes", [])) > 0, f"HTTP {st_s} stops={len(s_json.get('stops', []))} routes={len(s_json.get('routes', []))}")

    st_r, _, raw_r = _fetch(f"{base}/api/route/{urllib.parse.quote('BMTC:2a862777137d')}")
    r_json = json.loads(raw_r) if st_r == 200 else {}
    _scan_names(r_json, "route", leaks)
    check("/api/route", st_r == 200 and r_json.get("route_short_name") == "280-F", f"HTTP {st_r} short={r_json.get('route_short_name')}")

    st_t, _, raw_t = _fetch(f"{base}/api/timetable?route={urllib.parse.quote('BMTC:2a862777137d')}&direction=0")
    t_json = json.loads(raw_t) if st_t == 200 else {}
    _scan_names(t_json, "timetable", leaks)
    check("/api/timetable", st_t == 200 and len(t_json.get("departures", [])) > 0, f"HTTP {st_t} deps={len(t_json.get('departures', []))}")

    # 5. 5 real Bengaluru plan + fare pairs
    plan_ok = 0
    fare_ok = 0
    plan_times: list[float] = []
    for o_q, d_q, when_s in CORRIDOR_QUERIES:
        _, _, ro = _fetch(f"{base}/api/search?q={urllib.parse.quote(o_q)}")
        _, _, rd = _fetch(f"{base}/api/search?q={urllib.parse.quote(d_q)}")
        o_stops = json.loads(ro).get("stops", [])
        d_stops = json.loads(rd).get("stops", [])
        if not o_stops or not d_stops:
            continue
        o_id, d_id = o_stops[0]["stop_id"], d_stops[0]["stop_id"]
        t0 = time.perf_counter()
        sp, _, rp = _fetch(f"{base}/api/plan?from={urllib.parse.quote(o_id)}&to={urllib.parse.quote(d_id)}&when={when_s}")
        plan_times.append((time.perf_counter() - t0) * 1000.0)
        pj = json.loads(rp) if sp == 200 else {}
        _scan_names(pj, f"plan:{o_q}->{d_q}", leaks)
        if sp == 200 and len(pj.get("options", [])) > 0:
            plan_ok += 1
        sf, _, rf = _fetch(f"{base}/api/fare?from_stop={urllib.parse.quote(o_id)}&to_stop={urllib.parse.quote(d_id)}")
        fj = json.loads(rf) if sf == 200 else {}
        if sf == 200 and float(fj.get("price", 0)) > 0:
            fare_ok += 1
    avg_ms = sum(plan_times) / max(1, len(plan_times))
    check("5-pair /api/plan", plan_ok == 5, f"{plan_ok}/5 solved (avg {avg_ms:.1f} ms)")
    check("5-pair /api/fare", fare_ok == 5, f"{fare_ok}/5 priced > 0 INR")

    # 6. Static CDN & Re:Claim 6 GLB models
    st_g, _, _ = _fetch(f"{base}/data/stops.geojson")
    st_m, _, raw_m = _fetch(f"{base}/assets/models/models.json")
    check("Static stops + models.json", st_g == 200 and st_m == 200 and b"sarige-bs6" in raw_m, f"stops={st_g} manifest={st_m}")

    glb_ok = 0
    for fn in MODELS:
        sm, _, rm = _fetch(f"{base}/assets/models/{fn}")
        if sm == 200 and len(rm) > 1024:
            glb_ok += 1
    check("6 Re:Claim 3D GLBs", glb_ok == len(MODELS), f"{glb_ok}/{len(MODELS)} loaded")

    # 7. Zero raw ID leaks
    check("Zero raw ID leaks", len(leaks) == 0, f"leaks={len(leaks)}" + (f" sample={leaks[:3]}" if leaks else ""))

    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
