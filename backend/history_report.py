"""Reports from data/history.db + data/eta_log.db: uptime by hour, silent buses, growth, ETA error."""

from __future__ import annotations

import argparse
import sqlite3
import zlib
from pathlib import Path
from typing import Any

from backend.config import load_settings
from backend.eta_report import compute_eta_report
from backend.history_logger import HistoryLogger, _POINT_STRUCT


def compute_history_report(
    history_db_path: Path,
    *,
    eta_db_path: Path | None = None,
    silent_minutes: int = 30,
) -> dict[str, Any]:
    """Summarize feed uptime by hour, buses that stopped reporting, and DB growth."""
    hl = HistoryLogger(history_db_path)
    metrics = hl.get_metrics()

    if not history_db_path.exists():
        out: dict[str, Any] = {
            "status": "no_history_yet",
            "metrics": metrics,
            "hourly": [],
            "silent_vehicles": [],
        }
        if eta_db_path is not None:
            out["eta_accuracy"] = compute_eta_report(eta_db_path)
        return out

    with sqlite3.connect(history_db_path, timeout=5.0) as conn:
        conn.row_factory = sqlite3.Row
        hourly_rows = conn.execute(
            """
            SELECT strftime('%Y-%m-%d %H:00', recorded_at, 'unixepoch', '+5 hours', '+30 minutes') AS hour_ist,
                   COUNT(*) AS polls,
                   SUM(ok) AS ok_polls,
                   ROUND(AVG(CASE WHEN ok = 1 THEN bus_count END), 1) AS avg_buses,
                   MAX(bus_count) AS max_buses
            FROM feed_poll_history
            GROUP BY hour_ist
            ORDER BY hour_ist DESC
            LIMIT 48
            """
        ).fetchall()

        silent_vehicles: list[dict[str, Any]] = []
        has_chunks = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='position_chunks'"
        ).fetchone()
        if has_chunks:
            max_ts_row = conn.execute("SELECT MAX(max_ts) AS m FROM position_chunks").fetchone()
            newest_ts = int(max_ts_row["m"]) if (max_ts_row and max_ts_row["m"] is not None) else 0
            if newest_ts > 0:
                cutoff_recent = newest_ts - 4 * 3600
                silent_before = newest_ts - (silent_minutes * 60)
                veh_map = {
                    int(r[0]): str(r[1])
                    for r in conn.execute("SELECT id, vehicle_no FROM dim_vehicles")
                }
                rt_map = {
                    int(r[0]): str(r[1])
                    for r in conn.execute("SELECT id, route_no FROM dim_routes")
                }
                last_seen_by_vid: dict[int, tuple[int, int]] = {}
                for row in conn.execute(
                    "SELECT max_ts, payload FROM position_chunks WHERE max_ts >= ? ORDER BY max_ts ASC",
                    (cutoff_recent,),
                ):
                    cts = int(row["max_ts"])
                    raw = zlib.decompress(row["payload"])
                    for vid, rid, _lat, _lon, _spd in _POINT_STRUCT.iter_unpack(raw):
                        prev = last_seen_by_vid.get(vid)
                        if prev is None or cts >= prev[0]:
                            last_seen_by_vid[vid] = (cts, rid)
                silent_pairs = [
                    (cts, vid, rid)
                    for vid, (cts, rid) in last_seen_by_vid.items()
                    if cts < silent_before
                ]
                silent_pairs.sort(reverse=True)
                for cts, vid, rid in silent_pairs[:50]:
                    silent_vehicles.append(
                        {
                            "vehicle_no": veh_map.get(vid, str(vid)),
                            "route_no": rt_map.get(rid) or None,
                            "silent_minutes": round((newest_ts - cts) / 60.0, 1),
                        }
                    )
        else:
            has_legacy = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='position_history'"
            ).fetchone()
            if has_legacy:
                max_ts_row = conn.execute("SELECT MAX(recorded_at) AS m FROM position_history").fetchone()
                newest_ts = int(max_ts_row["m"]) if (max_ts_row and max_ts_row["m"] is not None) else 0
                if newest_ts > 0:
                    cutoff_recent = newest_ts - 4 * 3600
                    silent_before = newest_ts - (silent_minutes * 60)
                    s_rows = conn.execute(
                        """
                        SELECT vehicle_no,
                               MAX(route_no) AS route_no,
                               MAX(recorded_at) AS last_seen
                        FROM position_history
                        WHERE recorded_at >= ? AND in_service = 1
                        GROUP BY vehicle_no
                        HAVING MAX(recorded_at) < ?
                        ORDER BY last_seen DESC
                        LIMIT 50
                        """,
                        (cutoff_recent, silent_before),
                    ).fetchall()
                    silent_vehicles = [
                        {
                            "vehicle_no": r["vehicle_no"],
                            "route_no": r["route_no"],
                            "silent_minutes": round((newest_ts - int(r["last_seen"])) / 60.0, 1),
                        }
                        for r in s_rows
                    ]

    report: dict[str, Any] = {
        "status": "ok",
        "metrics": metrics,
        "hourly": [dict(r) for r in hourly_rows],
        "silent_vehicles": silent_vehicles,
    }
    if eta_db_path is not None:
        report["eta_accuracy"] = compute_eta_report(eta_db_path)
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description="Report BMTC feed uptime, bus counts, silent buses, and growth")
    parser.add_argument("--history-db", type=Path, default=None)
    parser.add_argument("--eta-db", type=Path, default=None)
    parser.add_argument("--silent-minutes", type=int, default=30)
    args = parser.parse_args()

    cfg = load_settings()
    h_path = args.history_db or cfg.history_db_path
    e_path = args.eta_db or cfg.eta_log_path
    rep = compute_history_report(h_path, eta_db_path=e_path, silent_minutes=args.silent_minutes)

    m = rep["metrics"]
    print(f"History Storage ({h_path}): size={m['size_mb']} MB | positions={m['position_rows']} | polls={m['poll_rows']}")
    print(f"Growth est: ~{m['rows_per_day_est']} rows/day (~{m['mb_per_day_est']} MB/day, retention={m['retention_days']}d -> ~{m['projected_retention_mb']} MB, cap={m['max_mb']} MB)")
    print("\nFeed Uptime & Tracked Buses by Hour (IST):")
    for h in rep["hourly"]:
        up_pct = round((h["ok_polls"] / h["polls"]) * 100.0, 1) if h["polls"] else 0.0
        print(f"  {h['hour_ist']}: polls={h['ok_polls']}/{h['polls']} ({up_pct}%) | avg_buses={h['avg_buses']} | max={h['max_buses']}")
    print(f"\nSilent / Stopped-Reporting In-Service Vehicles (>{args.silent_minutes}m, within last 4h): {len(rep['silent_vehicles'])}")
    for v in rep["silent_vehicles"][:15]:
        print(f"  {v['vehicle_no']} ({v['route_no'] or '-'}) silent {v['silent_minutes']} min")
    if "eta_accuracy" in rep:
        ea = rep["eta_accuracy"]
        print(f"\nETA Accuracy ({ea['status']}, n={ea['total_observations']}):")
        for lbl, st in ea["by_label"].items():
            print(f"  {lbl:10s}: n={st['count']} | avg_abs={st['avg_abs_error_s']}s | med_abs={st['median_abs_error_s']}s")


if __name__ == "__main__":
    main()
