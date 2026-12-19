# Deploying BMTC Live on Vercel (Hobby / GitHub Auto-Deploy)

**Deployment status in this workspace:** **not deployed** (verified locally via Vite + FastAPI `StaticDataStore` and production build; follow the exact steps below to publish live).

## 1. Architecture Summary
Everything runs inside one Vercel project (`vercel.json`, Mumbai region `bom1`):
- **Static CDN (`dist/`)**: Vite WebGL app, Service Worker (`/sw.js`), Re:Claim 6-model 3D GLBs + Draco WASM (`/assets/models/`, `/assets/draco/`), and prebuilt GTFS lookups/shards (`/data/*` — `887.8 KB` gzipped initial load).
- **Python Serverless API (`api/index.py` -> `backend.main:app`)**: Serves `/api/health`, `/api/version`, `/api/stats`, `/api/search`, `/api/route/*`, `/api/timetable`, `/api/fare`, `/api/plan`, `/api/live`, `/api/stop/*/arrivals`, `/api/nearby`, `/api/bus/*` using prebuilt compressed bundles in `api/_data/` (`9.17 MB`, no SQLite/VPS required).
- **Edge Caching**: `/api/live` sets `public, max-age=0, s-maxage=10, stale-while-revalidate=30, stale-if-error=300` so concurrent commuters share one upstream poll.

## 2. Repository Hygiene (Verified)
- `git ls-files`: `285` files, `48.33 MB` total (< 100 MB target).
- Largest tracked file: `api/_data/core.bin.zlib` (`2.86 MB`, well under GitHub's 50 MB warning / 100 MB hard limit).
- Excluded from Git & Vercel (`.gitignore`, `.vercelignore`): `.venv/`, `node_modules/`, `gtfs/`, `data/*.db`, `dist/`, `frontend/dist/`, `logs/`, `docs/samples/`.

## 3. Exact Vercel Project Settings
1. Push repository to GitHub (`git push origin main` / `master`).
2. In **Vercel -> Add New -> Project -> Import Git Repository**:
   - **Root Directory**: `.` (repository root — where `vercel.json`, `package.json`, `requirements.txt`, `api/` live)
   - **Framework Preset**: `Other` (`"framework": null` in `vercel.json`)
   - **Install Command**: `cd frontend && npm ci` (configured in `vercel.json`)
   - **Build Command**: `npm run build` (`node scripts/vercel_build.mjs`, configured in `vercel.json`)
   - **Output Directory**: `dist` (configured in `vercel.json`)
   - **Node.js Version**: Project Settings default (`22.x` or `20.x`; `package.json` omits `engines` so Project Settings apply cleanly)
   - **Python Runtime**: auto-installed from root `requirements.txt` (`fastapi`, `uvicorn`, `httpx`, `pydantic`).

## 4. Optional Environment Variables (No Secrets Required)
- `VITE_ENABLE_RECLAIM_MODELS`: `"true"` (default) or `"false"` to disable 3D `.glb` models immediately.
- `DISABLE_RECLAIM_UPSTREAM` / `VITE_DISABLE_RECLAIM_UPSTREAM`: `"0"` (default) or `"1"` to pause all upstream `reclaim.city` fetches cleanly (`"Live tracking is paused"`).
- `VITE_TILE_STYLE_URL`: defaults to `https://tiles.openfreemap.org/styles/liberty`.
- `VITE_POLL_INTERVAL_MS`: defaults to `12000` (adapted slower when browser `Save-Data` is on).
- `BMTC_CORS_ORIGINS`: leave unset in Vercel production (`*.vercel.app` + same-origin allowed cleanly); set comma-separated custom domain(s) if adding a custom domain.

## 5. Post-Deploy Smoke Check
Once Vercel finishes building your `https://<your-app>.vercel.app` URL, run:
```bash
python scripts/check_deploy.py https://<your-app>.vercel.app
```
Confirm every check prints `PASS` (HTML, `/api/version`, `/api/live > 0`, `/api/search`, `/api/route/*`, `/api/plan`, `/api/fare`, zero raw ID leaks, all 6 `.glb` models `200 OK`).

## 6. Refreshing Static GTFS Data Later
```bash
python -m tools.prep
python scripts/build_static_data.py
git add api/_data frontend/public/data docs/static-data-sizes.md
git commit -m "chore: refresh prebuilt BMTC static data"
git push
```
