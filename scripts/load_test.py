"""Concurrency load test (400 concurrent clients) and payload size audit for BMTC Live."""

from __future__ import annotations

import asyncio
import gzip
import os
import subprocess
import sys
import time
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]


def pct(sorted_vals: list[float], p: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = min(len(sorted_vals) - 1, max(0, int(round((p / 100.0) * (len(sorted_vals) - 1)))))
    return round(sorted_vals[idx], 2)


async def wait_ready(client: httpx.AsyncClient) -> None:
    for _ in range(60):
        try:
            r = await client.get("/api/health")
            if r.status_code == 200:
                return
        except Exception:
            pass
        await asyncio.sleep(0.25)
    raise RuntimeError("Server did not become healthy")


async def run_load(base_url: str, workers: int = 400, rounds: int = 3) -> None:
    limits = httpx.Limits(max_connections=workers + 50, max_keepalive_connections=workers)
    async with httpx.AsyncClient(
        base_url=base_url,
        timeout=httpx.Timeout(15.0),
        limits=limits,
    ) as client:
        await wait_ready(client)

        # 1. Payload audit (typical viewport vs whole city, raw vs gzipped)
        vp_raw = await client.get(
            "/api/live",
            params={"bbox": "77.54,12.92,77.65,13.02"},
            headers={"Accept-Encoding": "identity"},
        )
        vp_gz = await client.get(
            "/api/live",
            params={"bbox": "77.54,12.92,77.65,13.02"},
            headers={"Accept-Encoding": "gzip"},
        )
        city_raw = await client.get(
            "/api/live",
            params={"bbox": "77.30,12.70,77.95,13.25"},
            headers={"Accept-Encoding": "identity"},
        )
        city_gz = await client.get(
            "/api/live",
            params={"bbox": "77.30,12.70,77.95,13.25"},
            headers={"Accept-Encoding": "gzip"},
        )
        vp_cnt = vp_raw.json()["count"]
        city_cnt = city_raw.json()["count"]
        vp_gz_bytes = len(gzip.compress(vp_raw.content))
        city_gz_bytes = len(gzip.compress(city_raw.content))
        print(
            f"PAYLOAD viewport(count={vp_cnt}): raw={len(vp_raw.content)/1024:.1f}KB "
            f"gzip={vp_gz_bytes/1024:.1f}KB (enc={vp_gz.headers.get('content-encoding')})"
        )
        print(
            f"PAYLOAD citywide(count={city_cnt}): raw={len(city_raw.content)/1024:.1f}KB "
            f"gzip={city_gz_bytes/1024:.1f}KB (enc={city_gz.headers.get('content-encoding')})"
        )

        # Resolve real stops once for mixed plan workload
        maj = (await client.get("/api/search", params={"q": "Kempegowda Bus Station"})).json()["stops"][0]["stop_id"]
        sb = (await client.get("/api/search", params={"q": "Silk Board"})).json()["stops"][0]["stop_id"]

        latencies: dict[str, list[float]] = {"live": [], "search": [], "plan": []}
        errors: dict[str, int] = {"live": 0, "search": 0, "plan": 0}
        sem = asyncio.Semaphore(workers)

        async def worker_task(idx: int) -> None:
            async with sem:
                for step in range(rounds):
                    kind = ("live", "live", "search", "plan")[(idx + step) % 4]
                    t0 = time.perf_counter()
                    try:
                        if kind == "live":
                            r = await client.get("/api/live", params={"bbox": "77.54,12.92,77.65,13.02"})
                        elif kind == "search":
                            q = ("Majestic", "500-CA", "Silk Board", "KIA")[idx % 4]
                            r = await client.get("/api/search", params={"q": q})
                        else:
                            r = await client.get("/api/plan", params={"from": maj, "to": sb, "when": "09:30"})
                        dt = (time.perf_counter() - t0) * 1000.0
                        if r.status_code == 200:
                            latencies[kind].append(dt)
                        else:
                            errors[kind] += 1
                    except Exception:
                        errors[kind] += 1

        t_start = time.perf_counter()
        await asyncio.gather(*(worker_task(i) for i in range(workers)))
        total_s = time.perf_counter() - t_start
        total_ok = sum(len(v) for v in latencies.values())
        total_err = sum(errors.values())

        print(f"LOADTEST workers={workers} requests={total_ok+total_err} ok={total_ok} err={total_err} elapsed={total_s:.2f}s rps={total_ok/max(0.01,total_s):.1f}")
        for k, vals in latencies.items():
            s = sorted(vals)
            print(
                f"  {k:6s}: n={len(s)} err={errors[k]} "
                f"p50={pct(s, 50)}ms p95={pct(s, 95)}ms p99={pct(s, 99)}ms"
            )


def main() -> None:
    port = 8019
    env = os.environ.copy()
    env["BMTC_ENABLE_POLLER"] = "false"
    env["BMTC_RL_LIVE_RPM"] = "0"
    env["BMTC_RL_SEARCH_RPM"] = "0"
    env["BMTC_RL_PLAN_RPM"] = "0"

    # Use a fresh snapshot captured right now (from disk data/live_snapshot.json)
    proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "backend.main:app", "--host", "127.0.0.1", "--port", str(port), "--log-level", "error"],
        cwd=str(ROOT),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        asyncio.run(run_load(f"http://127.0.0.1:{port}", workers=400, rounds=3))
        ps = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-Command",
                (
                    "(Get-Process python* -ErrorAction SilentlyContinue | "
                    "Sort-Object WorkingSet64 -Descending | Select-Object -First 1 | "
                    "ForEach-Object { \"rss_mb={0:N1} cpu_s={1:N2}\" -f ($_.WorkingSet64/1MB), $_.CPU })"
                ),
            ],
            capture_output=True,
            text=True,
        )
        print(f"SERVER_PROC: {ps.stdout.strip()}", flush=True)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()


if __name__ == "__main__":
    main()
