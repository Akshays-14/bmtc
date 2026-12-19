# Part 1A Diagnosis: Vercel Deployment (`https://bmtc-theta.vercel.app/`) & Raw Route/Stop IDs

Diagnosed **2026-12-18** before modifying runtime code, by probing the live Vercel deployment, sampling the upstream `reclaim.city` feeds, and reproducing the missing-DB serverless path locally.

---

## 1. What Runs Where Today

| Component | Current Host / Location | Observed State |
|---|---|---|
| **Frontend Host** | Vercel (`https://bmtc-theta.vercel.app/`) | Serves static Vite production bundle (`dist/index.html` `6,974 B`, `/assets/index-CXhg94BA.js`, `/assets/models-original/models.json` — all `HTTP 200`). `VITE_API_BASE_URL` is unset (`""`), so browser calls relative `/api/*` on `bmtc-theta.vercel.app`. Only hostname guard `localhost`/`127.0.0.1` for local-dev `?modelSet=private` appears in JS; zero hardcoded `127.0.0.1` API URLs. |
| **Backend API** | Vercel Python Serverless (`api/index.py` -> `backend/main.py`) | Mounted via `/api/(.*)` rewrite with `VERCEL=1`, `env="production"`, `enable_poller=false`, `serverless=true`. Runs with `maxDuration: 15` s. |
| **Database (`bmtc.db`)** | **Absent on Vercel** (exists only locally at `data/bmtc.db`, `446,984,192 B` / ~426 MiB) | `data/` is in `.gitignore` and `.vercelignore`, so `db="missing_serverless"` in `/api/health` and `0` rows in `/api/stats`. |
| **Live Poller** | Ephemeral per-container on-demand `LiveFeedPoller.ensure_fresh()` | No continuous 24/7 loop on Vercel; each cold/expired serverless instance writes ephemeral JSON to `/tmp/bmtc-live/live_snapshot.json` and triggers `poll_once()` inline inside HTTP requests. |

### Observed Failing & Degraded Requests on `https://bmtc-theta.vercel.app/` (`2026-12-18`)
1. **`GET /api/health`**: returned `HTTP 200` on an already-warm hit (`live_count: 5200`), then **`HTTP 504`** (`FUNCTION_INVOCATION_TIMEOUT`) on the very next request when `ensure_fresh()` ran inline on a cold/expired container.
2. **`GET /api/live?bbox=77.54,12.93,77.64,13.02`**: returned `HTTP 200` when warm (with raw `"route_no": "BMTC:9d8974baddfc"`), whereas **`GET /api/live?bbox=77.35,12.75,77.85,13.20`** timed out (`ReadTimeout > 25 s` / Vercel `504`). When `/api/live` times out or 504s, the frontend shows **"0 buses in view"** (`liveCountBadge` initialized at `0`).
3. **`GET /api/stops`**: `HTTP 200 {"type":"FeatureCollection","features":[]}` (0 stops).
4. **`GET /api/search?q=500`**: `HTTP 200 {"stops":[],"routes":[],"vehicles":[...]}` (`stops` and `routes` always empty; `vehicles` displays `"route_no": "BMTC:63b4f91cf8f3"`).
5. **Upstream `ensure_fresh()` bottleneck measured (`reclaim.city`)**:
   - `live/vehicles.json`: `757,536 B` (`836.7 ms`, **note**: `Access-Control-Allow-Origin` header is **missing** — browser direct fetch is blocked by CORS!)
   - `rt/vehicles_info.json`: `385,932 B` (`649.0 ms`, `ACAO: *`)
   - `rt/vehicle_positions.json`: `1,942,056 B` (`1,063.9 ms`, `ACAO: *`)
   - `rt/trip_updates.json`: **`7,049,065 B` (`6.72 MiB`, `1,183.3 ms` + retries, `ACAO: *`)**
   Sequentially fetching `vehicles_info.json` + `7 MiB` `trip_updates.json` + `vehicles.json` (plus `5,200`-row fallback parsing) inside a single 15-second Vercel Lambda easily exceeds `maxDuration: 15` -> `504`!

---

## 2. Root Cause of Raw Alphabetical / Hex Codes

Measured live across `5,198` buses from `reclaim.city/bengaluru/live/vehicles.json`:
- `vehicles_info.json` has **`route: null` / omitted on all `5,198 / 5,198` vehicles (`100%`)**! It only supplies `service` / fleet fields, never `route`.
- Every route key comes from `vehicles.json` column `row[1]` (`working`):
  - **`BMTC:<12 hex>` & `BMTC:<12 hex>~<variant>`**: `5,025` buses (`96.7%` of fleet, e.g. `BMTC:9c6c5510e004~1`, `BMTC:9d8974baddfc~1`). GTFS `routes.route_id` uses the base `BMTC:<12 hex>` (no `~n`).
  - **`c:<label>`**: `88` buses (e.g. `c:500-DG`, `c:V-500HK`, `c:MF-7A`).
  - **`B<digits>`**: `81` buses (e.g. `B18205`, `B16223`, `B3040` — BMTC internal block/depot IDs absent from `routes.txt`; `vehicles_info` is `null`, some carry flag `"F"` for Feeder).
- In `backend/live_poller.py:650-655` -> `backend/db.py:456-490` (`resolve_route_candidates`):
  1. When `data/bmtc.db` is missing on Vercel (`db="missing_serverless"`), `self._route_meta_map` is `None`.
  2. `db.py:468-489` strips `~1` from `BMTC:9d8974baddfc~1` -> appends `"BMTC:9d8974baddfc"` to `candidates_text`, finds no match in `_route_ids_by_short`, and returns **`"BMTC:9d8974baddfc"` verbatim as `resolved_no` -> `route_no`**.
  3. Similarly, even when `bmtc.db` *is* present locally, `B18205` is absent from `routes.txt`, so `resolve_route_candidates` returns raw **`"B18205"`** as `route_no`.

---

## 3. Can Vercel Run the Full Monolithic Backend?

Official Vercel Functions limitations (`https://vercel.com/docs/functions/limitations`, retrieved **2026-12-18**):
1. **Deployment bundle limit**: Standard Serverless Functions are capped at `250 MB` uncompressed (`500 MB` for Python). Our `data/bmtc.db` (`426 MiB`) + Python packages cannot be deployed in a standard Vercel Function (nor pushed to GitHub past the `100 MB` file limit).
2. **Execution duration**: Default Hobby/standard timeouts are `10–15 s` (`maxDuration: 15` in `vercel.json`). Polling `reclaim.city` + parsing `7 MiB` `trip_updates.json` on cold starts causes `504` timeouts.
3. **Filesystem**: Root deployment filesystem is read-only; `/tmp` is ephemeral (`500 MB` max) and isolated per container — snapshots, `history.db`, and `eta_log.db` disappear across container recycles.
4. **Background workers**: Vercel Serverless freezes/terminates execution once the HTTP response finishes; a persistent 10 s `LiveFeedPoller` daemon cannot run inside Vercel.

**Conclusion**: Host the **Vite PWA frontend + CDN edge live-proxy** on Vercel, and host the **FastAPI + `426 MiB bmtc.db` + 10 s background poller** on an **always-on container host with a persistent volume** (Fly.io or Render Starter), connected via `VITE_API_BASE_URL` or Vercel rewrites.
