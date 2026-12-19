# BMTC Live — Bengaluru Bus Tracking Web App

Mobile-first web application for exploring Bengaluru (BMTC) bus stops, live buses (2D WebGL + optional Re:Claim 3D fleet models), routes, timetables, fares, and journey planning — deployed cleanly on **Vercel** (`dist/` static CDN + Python serverless functions over prebuilt `api/_data/*.bin.zlib`, zero database server required).

> **Scope & Disclaimer:** Information and live tracker only (no tickets, passes, UPI/payments, or bookings). Not affiliated with BMTC or Re:Claim. Live bus feeds & 3D bus models are credited to [Re:Claim (`maps.reclaim.city/bmtc`)](https://maps.reclaim.city/bmtc/).

---

## Project Structure

```text
bmtc-live/
├── api/
│   ├── index.py            # Vercel Python serverless FastAPI entrypoint
│   ├── live_proxy.py       # Edge-cached /api/live-proxy fallback
│   └── _data/              # Prebuilt compressed static bundles (9.17 MB total)
├── backend/
│   ├── config.py           # Environment-driven configuration
│   ├── static_store.py     # SQLite-free store over api/_data/*.bin.zlib
│   ├── db.py               # Optional local SQLite read store (dev)
│   ├── live_poller.py      # On-demand upstream poll + GTFS-RT failover + snapshot
│   ├── models.py           # Shared Bus model, BusType classifier, RouteKeyResolver
│   ├── planner.py          # RAPTOR journey planner (direct + 1-transfer)
│   └── main.py             # FastAPI endpoints (/api/* + Gzip + CORS + security headers)
├── frontend/
│   ├── public/
│   │   ├── data/           # Static CDN stops GeoJSON, lookups, shards (EN + Kannada)
│   │   ├── assets/models/  # 6 Re:Claim bus GLBs + LODs + models.json + Draco WASM
│   │   ├── sw.js           # Offline/network-first SW with single-reload update prompt
│   │   └── manifest.webmanifest
│   └── src/                # Vite + TypeScript + MapLibre GL JS + Three.js 3D layer
├── tools/
│   ├── prep.py             # Dev GTFS -> data/bmtc.db builder
│   └── refresh_gtfs.py     # Atomic SQLite refresh & rollback CLI
├── scripts/
│   ├── build_static_data.py # Builds committed api/_data/ + frontend/public/data/
│   ├── vercel_build.mjs    # Root npm build script for Vercel
│   └── check_deploy.py     # Live/local deployment verification script
├── docs/                   # Data formats, sources, limits, deploy & model docs
├── shared/                 # i18n, bus_types, fleet_series, bus_models, helplines
└── vercel.json             # Vercel build, rewrites, CDN cache & security headers
```

---

## 1. Running Locally

### Prerequisites
- Python 3.11+ (`python -m venv .venv`, `pip install -r backend/requirements.txt`)
- Node.js 20+ (`cd frontend && npm install`)

### Start Backend & Frontend (One Command Each)
1. **Backend** (works with `api/_data/` automatically even without `data/bmtc.db`):
   ```bash
   uvicorn backend.main:app --host 127.0.0.1 --port 8000
   ```
2. **Frontend** (from `frontend/`):
   ```bash
   npm run dev
   ```
   Open `http://localhost:5173`.

---

## 2. Testing on a Real Phone (HTTPS Required for GPS & SW)

Mobile browsers require `https://` for `navigator.geolocation` and Service Workers:
```bash
cloudflared tunnel --url http://localhost:5173
```
(Or deploy straight to Vercel using [docs/deploy-vercel.md](docs/deploy-vercel.md), which provides automatic HTTPS.)

---

## 3. Environment Variables & Kill Switches

| Variable | Default | Purpose |
| --- | --- | --- |
| `VITE_ENABLE_RECLAIM_MODELS` | `true` | Set `false` to disable 3D `.glb` bus models (2D discs only) |
| `DISABLE_RECLAIM_UPSTREAM` | `0` | Set `1` on server to halt upstream `maps.reclaim.city` calls (`"Live tracking is paused"`) |
| `VITE_DISABLE_RECLAIM_UPSTREAM` | `0` | Set `1` on client to pause direct browser live polling |
| `VITE_POLL_INTERVAL_MS` | `12000` | Live poll interval in ms (throttled slower under browser `Save-Data`) |
| `VITE_TILE_STYLE_URL` | `https://tiles.openfreemap.org/styles/liberty` | MapLibre style URL (EN/ಕನ್ನಡ label switching) |
| `VITE_API_BASE` | `""` | Optional external API base URL (empty = same-origin `/api/*`) |
| `BMTC_CORS_ORIGINS` | `""` | Comma-separated origins (prod allows `*.vercel.app` automatically) |

---

## 4. Refreshing GTFS Data & Static Artifacts

When updated GTFS CSVs are placed in `./gtfs/`:
```bash
python -m tools.prep
python scripts/build_static_data.py
```
This rebuilds `api/_data/*.bin.zlib` and `frontend/public/data/*` (verified against `fare_rules`, `887.8 KB` gzipped initial load, `48.33 MB` total repo size). See [docs/deploy-vercel.md](docs/deploy-vercel.md) for Vercel deployment and verification (`python scripts/check_deploy.py <url>`).

---

## 5. Attribution & Licensing

- See [NOTICE.md](NOTICE.md), [docs/sources.md](docs/sources.md), and [docs/data-permission-log.md](docs/data-permission-log.md) for third-party feed credits, Re:Claim 3D model notes, and open-source licenses.
