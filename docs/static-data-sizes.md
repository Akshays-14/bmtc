# Build-Time Static Data Size & Compression Budget

Generated: 2026-12-19T10:08:10.197403+00:00  
Build hash: `f8a8d4db0338` | GTFS date: `20261109`  
Fare rules verification: **250/250 random pairs exact match** (covering 4,076,274 `fare_rules` rows).

| Artifact | Raw (KB) | Gzip (KB) | Brotli (KB) | Purpose |
| --- | ---: | ---: | ---: | --- |
| `frontend/public/data/meta.json` | 0.5 | 0.3 | n/a | Build hash, GTFS date, coverage stats (CDN) |
| `frontend/public/data/stops.geojson` | 2088.7 | 410.7 | n/a | All 10,165 map stop pins + clusters (CDN) |
| `frontend/public/data/stops_lookup.json` | 868.3 | 256.8 | n/a | stop_id -> EN/KN name resolver (CDN) |
| `frontend/public/data/routes_lookup.json` | 1809.0 | 220.1 | n/a | BMTC:<hex> -> route/dest resolver (CDN) |
| `frontend/public/data/search_index.json` | 2635.8 | 565.1 | n/a | Offline-ready stop + route search index (CDN) |
| `frontend/public/data/shapes (64 shards)` | 15831.0 | 3732.9 | n/a | Simplified route polylines, lazy per route (CDN) |
| `frontend/public/data/timetables (64 shards)` | 12242.5 | 2520.3 | n/a | Departures (secs, 24h+), lazy per route (CDN) |
| `api/_data/meta.json` | 0.5 | 0.3 | n/a | Serverless /api/version metadata |
| `api/_data/core.bin.zlib` | 2924.2 | 2925.2 | n/a | Serverless stops, routes, variants, calendar, aliases |
| `api/_data/planner.bin.zlib` | 1171.0 | 1169.7 | n/a | Serverless RAPTOR patterns, 76,675 trips, <=600m walks |
| `api/_data/fares.bin.zlib` | 2199.2 | 2199.9 | n/a | Exact per-route NxN matrix for all 4,076,274 fare_rules |
| `api/_data/shapes.bin.zlib` | 2877.5 | 2877.7 | n/a | Compact binary shapes for /api/route/{id} |

- **Initial page static data payload (stops + lookups + meta):** **887.8 KB gzipped** (target < 2,560 KB / 2.5 MB).
- **All static + serverless data committed:** **43.60 MB raw** / **16.48 MB gzipped** (target < 100 MB total, 0 files > 50 MB).
- **Largest single file:** 2.86 MB (`api/_data/core.bin.zlib`).
