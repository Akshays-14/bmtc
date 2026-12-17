# Sanitized Live Feed Samples (`docs/samples/`)

Captured: **2026-12-14 ~01:03 IST** (local time `01:02` AM) from `https://maps.reclaim.city/bengaluru/`.

- `vehicles_sample.json`: First 25 rows from `live/vehicles.json` (total at capture: 92 rows).
- `vehicles_info_sample.json`: Matching entries from `rt/vehicles_info.json` (total at capture: 92 entries).
- `now_sample.json`: First 5 rows from `live/now.json` (`fmt: 1`, `step: 5`, total at capture: 93 rows).

## Observed Distributions (01:03 IST, n=92; and 23:33 IST, n=998)
- **Flags (01:03 IST)**: `h` (65), `b` (65), `a` (55), `K` (46), `V` (8), `X` (5), `S` (3), `Z` (3), `o` (2), `n` (2), `u` (2), `D` (1)
- **Services (01:03 IST)**: `Vayu Vajra (airport)` (46), `None`/Ordinary (26), `Vajra (AC)` (8), `Express` (5), `Callbus / shuttle` (3), `Special or contract service` (3), `Depot run` (1)
- **Attributes (`vehicles_info.json`)**: `ac: True` (55/92 at 01:03; 173/996 at 23:33), `electric: None` (100%), `low_floor: None` (100%), `depot: None` (100%), `operator: None` (100%).
- **Trip status (`01:03 IST`)**: `scheduled` (31), `new` (26), `none` (35).
