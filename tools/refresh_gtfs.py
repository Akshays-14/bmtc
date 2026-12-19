"""Automated GTFS download/build, verification gate, atomic swap, and one-command rollback."""

from __future__ import annotations

import argparse
import asyncio
from contextlib import closing
import logging
import os
import shutil
import sqlite3
import tempfile
import time
import zipfile
from pathlib import Path
from typing import Any

import httpx

from backend.config import load_settings
from backend.db import DatabaseStore
from backend.models import BusTypeClassifier
from backend.planner import JourneyPlanner
from tools.prep import build_database

logger = logging.getLogger("bmtc.refresh_gtfs")

DEFAULT_GTFS_ZIP_URL = "https://maps.reclaim.city/gtfs/bengaluru.zip"


def _table_counts(db_path: Path) -> dict[str, int]:
    tables = ("stops", "routes", "trips", "stop_times", "shapes", "fare_rules")
    out: dict[str, int] = {}
    with closing(sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5.0)) as conn:
        for t in tables:
            out[t] = int(conn.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0])
    return out


def verify_database(
    new_db_path: Path,
    *,
    prev_db_path: Path | None,
    bus_types_path: Path,
    fares_fallback_path: Path,
    tolerance_ratio: float = 0.70,
) -> dict[str, Any]:
    """Verify SQLite integrity, row-count tolerance vs previous DB, search, fare, and plan."""
    if not new_db_path.exists():
        raise RuntimeError(f"Candidate DB missing: {new_db_path}")

    with closing(sqlite3.connect(f"file:{new_db_path}?mode=ro", uri=True, timeout=5.0)) as conn:
        chk = conn.execute("PRAGMA quick_check").fetchone()
        if not chk or str(chk[0]).lower() != "ok":
            raise RuntimeError(f"SQLite quick_check failed: {chk}")

    new_counts = _table_counts(new_db_path)
    for tbl, cnt in new_counts.items():
        if cnt <= 0:
            raise RuntimeError(f"Table '{tbl}' is empty ({cnt})")

    if prev_db_path is not None and prev_db_path.exists():
        prev_counts = _table_counts(prev_db_path)
        for tbl, prev_n in prev_counts.items():
            min_ok = int(prev_n * tolerance_ratio)
            if new_counts[tbl] < min_ok:
                raise RuntimeError(
                    f"Row count regression on '{tbl}': new={new_counts[tbl]} < {tolerance_ratio:.0%} of prev={prev_n}"
                )

    db = DatabaseStore(new_db_path, fares_fallback_path=fares_fallback_path)
    try:
        clf = BusTypeClassifier(bus_types_path)
        planner = JourneyPlanner(db, clf)

        s_res = db.search("Majestic", limit=4)
        if not s_res["stops"]:
            s_res = db.search("Kempegowda", limit=4)
        if not s_res["stops"]:
            raise RuntimeError("Sample stop search returned 0 results")

        r_res = db.search("500", limit=4)
        if not r_res["routes"]:
            raise RuntimeError("Sample route search returned 0 results")

        stop_a = s_res["stops"][0]["stop_id"]
        sb_res = db.search("Silk Board", limit=2)
        stop_b = (
            sb_res["stops"][0]["stop_id"]
            if sb_res["stops"]
            else (
                s_res["stops"][1]["stop_id"]
                if len(s_res["stops"]) > 1
                else stop_a
            )
        )

        fare = db.calculate_fare(stop_a, stop_b, service="ordinary")
        if fare["price"] <= 0:
            raise RuntimeError(f"Invalid sample fare: {fare}")

        plan = planner.plan("12.9767,77.5713", "12.9177,77.6238")
        if "options" not in plan:
            raise RuntimeError("Sample plan failed structure check")
    finally:
        db.close_connections()

    return {"counts": new_counts, "sample_fare": fare["price"], "sample_plan_ms": plan["elapsed_ms"]}


def download_and_extract_gtfs(zip_url: str, target_dir: Path) -> Path:
    target_dir.mkdir(parents=True, exist_ok=True)
    zip_path = target_dir / "gtfs.zip"
    with httpx.Client(timeout=httpx.Timeout(120.0), follow_redirects=True) as client:
        resp = client.get(zip_url)
        resp.raise_for_status()
        zip_path.write_bytes(resp.content)
    extract_dir = target_dir / "extracted"
    extract_dir.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path, "r") as zf:
        zf.extractall(extract_dir)
    return extract_dir


def rollback_database(db_path: Path) -> Path:
    bak_path = db_path.with_suffix(".db.bak")
    if not bak_path.exists():
        raise FileNotFoundError(f"Backup database not found: {bak_path}")
    with closing(sqlite3.connect(f"file:{bak_path}?mode=ro", uri=True, timeout=5.0)) as conn:
        chk = conn.execute("PRAGMA quick_check").fetchone()
        if not chk or str(chk[0]).lower() != "ok":
            raise RuntimeError(f"Backup quick_check failed: {chk}")
    os.replace(bak_path, db_path)
    return db_path


def run_refresh(
    *,
    gtfs_dir: Path,
    db_path: Path,
    zip_url: str | None = None,
    tolerance_ratio: float = 0.70,
    bus_types_path: Path,
    fares_fallback_path: Path,
    alert_webhook_url: str = "",
) -> dict[str, Any]:
    t0 = time.perf_counter()
    new_db_path = db_path.with_suffix(".db.new")
    bak_path = db_path.with_suffix(".db.bak")

    staging_tmp: Path | None = None
    src_gtfs = gtfs_dir
    try:
        if zip_url:
            staging_tmp = Path(tempfile.mkdtemp(prefix="bmtc_gtfs_"))
            src_gtfs = download_and_extract_gtfs(zip_url, staging_tmp)

        build_database(src_gtfs, new_db_path)
        ver = verify_database(
            new_db_path,
            prev_db_path=db_path if db_path.exists() else None,
            bus_types_path=bus_types_path,
            fares_fallback_path=fares_fallback_path,
            tolerance_ratio=tolerance_ratio,
        )

        # Retain rollback backup, then atomically swap new DB in
        if db_path.exists():
            shutil.copy2(db_path, bak_path)
        t_swap0 = time.perf_counter()
        os.replace(new_db_path, db_path)
        swap_ms = round((time.perf_counter() - t_swap0) * 1000.0, 2)

        return {
            "status": "swapped",
            "total_seconds": round(time.perf_counter() - t0, 2),
            "swap_ms": swap_ms,
            "backup_path": str(bak_path),
            **ver,
        }
    except Exception as exc:
        if new_db_path.exists():
            try:
                new_db_path.unlink()
            except OSError:
                pass
        if alert_webhook_url:
            try:
                httpx.post(
                    alert_webhook_url,
                    json={
                        "event": "gtfs_refresh_failed",
                        "severity": "critical",
                        "message": f"GTFS refresh verification failed (previous DB kept): {exc}",
                    },
                    timeout=5.0,
                )
            except Exception as webhook_exc:
                logger.warning("GTFS refresh webhook failed: %s", webhook_exc)
        raise
    finally:
        if staging_tmp is not None and staging_tmp.exists():
            shutil.rmtree(staging_tmp, ignore_errors=True)


def main() -> None:
    cfg = load_settings()
    parser = argparse.ArgumentParser(description="Verify, swap, or roll back BMTC GTFS SQLite DB")
    parser.add_argument("--gtfs-dir", type=Path, default=cfg.gtfs_dir)
    parser.add_argument("--db-path", type=Path, default=cfg.db_path)
    parser.add_argument("--zip-url", type=str, default=None, help=f"Optional zip URL (e.g. {DEFAULT_GTFS_ZIP_URL})")
    parser.add_argument("--tolerance-ratio", type=float, default=0.70)
    parser.add_argument("--rollback", action="store_true", help="Restore previous bmtc.db.bak atomically")
    args = parser.parse_args()

    if args.rollback:
        restored = rollback_database(args.db_path)
        print(f"Rolled back {restored} from backup.")
        return

    res = run_refresh(
        gtfs_dir=args.gtfs_dir,
        db_path=args.db_path,
        zip_url=args.zip_url,
        tolerance_ratio=args.tolerance_ratio,
        bus_types_path=cfg.bus_types_path,
        fares_fallback_path=cfg.fares_fallback_path,
        alert_webhook_url=cfg.alert_webhook_url,
    )
    print(f"Refresh succeeded: total={res['total_seconds']}s swap={res['swap_ms']}ms backup={res['backup_path']}")
    print("Verified counts:", res["counts"])


if __name__ == "__main__":
    main()
