# Deployment Status & Feature Matrix (Phase 7 Baseline -> Phase 7.5)

**Generated:** 2026-12-19  
**Git baseline tag:** `phase7` (commit `b4334e4`)

---

## 1. What Is Deployed Where Today

| Component | Local Dev (`localhost`) | Current Vercel Deployment (`bmtc-theta.vercel.app`) |
| --- | --- | --- |
| **Frontend** | Vite dev server (`http://localhost:5173`) | Static files built by `scripts/vercel_build.mjs` (`frontend/dist` -> `dist/`), served on Vercel CDN (`bom1` region) |
| **Backend / API** | FastAPI + Uvicorn (`http://127.0.0.1:8000`) | Vercel Python Functions: `api/index.py` (wraps `backend/main.py`, `maxDuration: 15`) and `api/live_proxy.py` (`/api/live-proxy`, `maxDuration: 10`) |
| **Database (`data/bmtc.db`)** | Present locally (~426 MB SQLite + FTS5) | **Not present** (`data/` excluded in `.vercelignore` and `vercel.json` `excludeFiles`) |
| **Live Bus Poller** | Background async poller every 5s in Uvicorn + disk snapshot | No background poller; `api/index.py` uses `serverless_poll` per invocation or `/api/live-proxy` |
| **3D Bus Models** | `VITE_MODEL_SET=private` (`assets/models-private/` + `models-private-lod/`) | `VITE_MODEL_SET=original` (`assets/models-original/` low-poly procedural models) |
| **Live Source Active** | `reclaim_primary` (`vehicles.json` + `vehicles_info.json` + `trip_updates.json`) via `/api/live/stream` or `/api/live` | `/api/live` (DB-less serverless) -> `/api/live-proxy` -> browser-direct `reclaim.city` -> IndexedDB |

## 2. Environment Variables Currently Used

- **Backend / Serverless (`backend/config.py`, `.env.example`):**
  - `BMTC_DB_PATH` (default `data/bmtc.db`), `BMTC_GTFS_DIR` (`gtfs`), `BMTC_SNAPSHOT_PATH` (`data/live_snapshot.json`)
  - `BMTC_LIVE_VEHICLES_URL` (`https://maps.reclaim.city/bengaluru/live/vehicles.json`)
  - `BMTC_LIVE_INFO_URL` (`https://maps.reclaim.city/bengaluru/rt/vehicles_info.json`)
  - `BMTC_POLL_INTERVAL_SECONDS`, `BMTC_UPSTREAM_TIMEOUT_SECONDS`, `BMTC_CORS_ORIGINS`
  - `BMTC_ENV`, `VERCEL` (triggers `serverless=True`), `ENABLE_3D_BUSES`, `BMTC_3D_MAX_BUSES`, `BMTC_ENABLE_DEBUG_ENDPOINTS`
- **Frontend (`frontend/src/config.ts`):**
  - `VITE_API_BASE` / `VITE_API_BASE_URL` (empty on same-origin Vercel deployment)
  - `VITE_TILE_STYLE_URL` (`https://tiles.openfreemap.org/styles/liberty`)
  - `VITE_POLL_INTERVAL_MS`, `VITE_MODEL_SET` (`original` forced in `package.json` prod build)

## 3. Root Causes of Issues Observed on Vercel

1. **Banner `"Static schedule database is not attached on this host..."`**: `api/index.py` runs with `db_store.health_check() == False` because `data/bmtc.db` (426 MB) cannot fit in Vercel Functions; `backend/main.py` returns `stats.db == "missing_serverless"` and `main.ts` shows the fallback banner.
2. **`"Watching bus: KA57F6436 (BMTC:2a862777137d) -> LChTjTRr"`**:
   - Without `bmtc.db`, `LChTjTRr` (verified in SQLite as `stop_id = "LChTjTRr"`, `stop_name = "Kyalasanahalli"`) is an 8-char mixed-case alphanumeric GTFS ID not caught by the hex-only `RAW_ID_RE`, and direct/proxy/bus-detail lookups lacked stop names.
   - `BMTC:2a862777137d` leaked when unmapped/older lookup or watched-bus cached objects did not resolve `BMTC:<hex>` cleanly on serverless/client paths.
3. **Persistent `"Update available / Reload"` banner**: Service Worker registration (`sw.js`) and `SKIP_WAITING` / `controllerchange` behavior left waiting workers or old cached API/shell artifacts across deployments.
4. **Wrong 3D models**: Vercel builds set `VITE_MODEL_SET=original`, loading the generated `city-ordinary` / `ac-coach` etc. instead of the six Re:Claim models.

## 4. Phase 7 Feature Matrix (Baseline Before Phase 7.5)

| Feature | Now on Vercel (`bmtc-theta.vercel.app`) | Locally (`localhost`) | Not at all |
| --- | --- | --- | --- |
| Live map + Locate me + clusters | Working (empty stop clusters on Vercel because `/api/stops` returns `[]` without DB) | Working | — |
| Live buses + type filter counts | Working via `/api/live` / `/api/live-proxy` | Working | — |
| Stop search & Route search | **Broken on Vercel** (`stops: []`, `routes: []`; only vehicle search works) | Working | — |
| Stop card & merged live/scheduled arrivals | **Broken on Vercel** (`503 Database unavailable`) | Working | — |
| Route sheet, two-column diagram & shapes | **Broken on Vercel** (`503 Database unavailable`) | Working | — |
| Journey Planner (`/api/plan`, backups, replan) | **Broken on Vercel** (`503 Database unavailable`) | Working | — |
| Fare calculator (`/api/fare`) & Fare chart | **Broken on Vercel** (`/api/fare` returns `503`; chart works from fallback JSON) | Working | — |
| Timetable (`/api/timetable`) | **Broken on Vercel** (`503 Database unavailable`) | Working | — |
| Nearby stops (`/api/nearby`) | **Broken on Vercel** (`503 Database unavailable`) | Working | — |
| Bus Panel + Watch bus + "Also on this route" | Partial (route keys / stop IDs leak raw codes like `LChTjTRr` without DB) | Working | — |
| 3D buses on map | Wrong models (`original` low-poly set instead of Re:Claim's 6 GLBs) | Working (`private` set) | — |
| Kannada map basemap labels (streets/places/POIs) | — | — | **Not at all** (tiles still English) |
| Live SSE delta stream (`/api/live/stream`) | **Not viable on Vercel** (requires always-on server / long connection) | Working | — |
| Position history SQLite + ETA calibration loop | **Broken on Vercel** (ephemeral FS, no persistent daemon/DB) | Working | — |
| Light theme default for new visitors | Partial / dark default mismatch | Partial | — |
