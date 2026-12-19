import gzip
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from backend.config import load_settings
from backend.db import DatabaseStore
from backend.live_poller import LiveFeedPoller
from backend.models import BusTypeClassifier

cfg = load_settings()
db = DatabaseStore(cfg.db_path)
clf = BusTypeClassifier(cfg.bus_types_path)
poller = LiveFeedPoller(
    vehicles_url=cfg.live_vehicles_url,
    info_url=cfg.live_info_url,
    trip_updates_url="",
    snapshot_path=cfg.snapshot_path,
    classifier=clf,
    db_store=db,
    poll_interval_seconds=5.0,
    timeout_seconds=10.0,
)

raw_city, gz_city = poller.get_compact_city_bytes()
street_cells = ["3879:648", "3879:649", "3880:648", "3880:649", "3878:648", "3878:649"]
street_snap = poller.get_compact_city_snapshot(cells=street_cells)
street_raw = json.dumps(street_snap, separators=(",", ":")).encode("utf-8")
street_gz = gzip.compress(street_raw, compresslevel=6)

# Simulate 300 clients computing cell deltas from a 2% movement poll tick
prev_city = {r[0]: r for r in json.loads(raw_city)["rows"]}
prev_street = {r[0]: r for r in street_snap["rows"]}
# Mutate 10% buses to mimic a 5s tick
if poller._buses:
    for b in poller._buses[::10]:
        b.lat = round(b.lat + 0.00015, 5)
        poller._compact_by_veh[b.vehicle_no.upper()] = poller._to_compact_row(b)
    poller._snapshot_version += 1

sample_delta_city, _ = poller.compute_cell_delta(prev_city, cells=None)
sample_delta_street, _ = poller.compute_cell_delta(prev_street, cells=street_cells)
delta_city_gz = len(gzip.compress(json.dumps(sample_delta_city, separators=(",", ":")).encode("utf-8"), 6))
delta_street_gz = len(gzip.compress(json.dumps(sample_delta_street, separators=(",", ":")).encode("utf-8"), 6))

t_cpu0 = time.process_time()
t_wall0 = time.perf_counter()
for _ in range(300):
    poller.compute_cell_delta(prev_street, cells=street_cells)
wall_ms = (time.perf_counter() - t_wall0) * 1000.0
cpu_ms = (time.process_time() - t_cpu0) * 1000.0

print(json.dumps({
    "total_buses": len(poller._buses),
    "city_compact_raw_kb": round(len(raw_city) / 1024, 1),
    "city_compact_gz_kb": round(len(gz_city) / 1024, 1),
    "street_cells_buses": len(street_snap["rows"]),
    "street_gz_kb": round(len(street_gz) / 1024, 1),
    "delta_city_5s_gz_bytes": delta_city_gz,
    "delta_city_bytes_per_sec": round(delta_city_gz / 5.0, 1),
    "delta_street_5s_gz_bytes": delta_street_gz,
    "delta_street_bytes_per_sec": round(delta_street_gz / 5.0, 1),
    "sim_300_clients_wall_ms": round(wall_ms, 2),
    "sim_300_clients_cpu_ms": round(cpu_ms, 2),
    "per_client_compute_ms": round(wall_ms / 300.0, 3),
}, indent=2))
