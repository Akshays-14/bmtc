"""CLI and helper to summarize ETA prediction accuracy from data/eta_log.db."""

from __future__ import annotations

import argparse
import sqlite3
import statistics
from pathlib import Path
from typing import Any

from backend.config import load_settings


def compute_eta_report(db_path: Path) -> dict[str, Any]:
    """Compute average and median ETA errors grouped by ETA label."""
    labels = ("LIVE", "ESTIMATED", "SCHEDULED")
    empty_buckets = {
        lbl: {
            "count": 0,
            "avg_error_s": None,
            "avg_abs_error_s": None,
            "median_abs_error_s": None,
        }
        for lbl in labels
    }
    if not db_path.exists():
        return {
            "status": "not enough data yet",
            "total_observations": 0,
            "by_label": empty_buckets,
        }

    with sqlite3.connect(db_path, timeout=5.0) as conn:
        conn.row_factory = sqlite3.Row
        table_exists = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='eta_observations'"
        ).fetchone()
        if not table_exists:
            return {
                "status": "not enough data yet",
                "total_observations": 0,
                "by_label": empty_buckets,
            }
        rows = conn.execute(
            "SELECT eta_label, error_seconds, abs_error_seconds FROM eta_observations"
        ).fetchall()

    grouped: dict[str, tuple[list[float], list[float]]] = {lbl: ([], []) for lbl in labels}
    for r in rows:
        lbl = str(r["eta_label"] or "").upper()
        if lbl not in grouped:
            grouped[lbl] = ([], [])
        grouped[lbl][0].append(float(r["error_seconds"]))
        grouped[lbl][1].append(float(r["abs_error_seconds"]))

    by_label: dict[str, dict[str, Any]] = {}
    total = len(rows)
    for lbl, (signed_vals, abs_vals) in grouped.items():
        if not abs_vals:
            by_label[lbl] = {
                "count": 0,
                "avg_error_s": None,
                "avg_abs_error_s": None,
                "median_abs_error_s": None,
            }
        else:
            by_label[lbl] = {
                "count": len(abs_vals),
                "avg_error_s": round(statistics.mean(signed_vals), 1),
                "avg_abs_error_s": round(statistics.mean(abs_vals), 1),
                "median_abs_error_s": round(statistics.median(abs_vals), 1),
            }

    return {
        "status": "ok" if total >= 5 else "not enough data yet",
        "total_observations": total,
        "by_label": by_label,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Report observed BMTC ETA prediction accuracy")
    parser.add_argument(
        "--db",
        type=Path,
        default=None,
        help="Path to eta_log.db (defaults to settings.eta_log_path)",
    )
    args = parser.parse_args()
    db_path = args.db or load_settings().eta_log_path
    report = compute_eta_report(db_path)

    print(f"ETA Accuracy Report ({db_path})")
    print(f"Status: {report['status']} (total observations: {report['total_observations']})")
    for lbl, stats in report["by_label"].items():
        print(
            f"  {lbl:10s}: n={stats['count']} | "
            f"avg_abs={stats['avg_abs_error_s']}s | "
            f"median_abs={stats['median_abs_error_s']}s | "
            f"avg_signed={stats['avg_error_s']}s"
        )


if __name__ == "__main__":
    main()
