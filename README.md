# BMTC Live — Bengaluru Bus Tracking Web App (Phase 1 + Phase 2)

Mobile-first web application for exploring Bengaluru (BMTC) bus stops, routes, timetables, fares, journey planning, and live bus positions on a WebGL MapLibre map.

Live data is sourced server-side from [reclaim.city](https://maps.reclaim.city/bmtc/) (`vehicles.json` + `vehicles_info.json` + `rt/trip_updates.json`) and merged with static GTFS data compiled into SQLite (`bmtc.db`).

> **Upstream Polling Load Note**: Default server polling runs every **5 s** (`BMTC_POLL_INTERVAL_SECONDS=5`), honouring `ETag`/`Last-Modified`, HTTP `gzip`, and automatic `10 s` backoff on `429`/`5xx`, pushing only changed spatial-grid deltas to connected clients over `/api/live/stream`. Please credit **reclaim.city** prominently in all UI views and coordinate with reclaim.city before scaling production deployments.

### Phase 2 Additions
- **Full Static GTFS**: Imports `fare_attributes.txt`, `fare_rules.txt` (4.07M rules in compact `WITHOUT ROWID` lookup), `translations.txt` (97.5% Kannada stop names), `calendar.txt` (weekday/Saturday/Sunday/holiday), post-midnight `>24:00:00` seconds, and precomputed RAPTOR `planner_patterns`/`planner_trips` tables.
- **Live Merge & ETAs**: Merges `vehicles.json` + `vehicles_info.json` + `rt/trip_updates.json` + static shapes/timetables; labels arrivals as `LIVE`, `ESTIMATED`, or `SCHEDULED`; hides out-of-service buses on the map.
- **Mobile-First Commuter Flows**: 5-tab bottom nav (`Map`, `Nearby`, `Plan`, `Fare`, `More`), actionable Stop Search (`Directions`, `From here`, `To here`, `Fare`, `Timetable`, `Arrivals`), tap-a-bus sheet with `"Track this bus"` follow mode & Web Share, auto-refreshing Stop arrivals sheet, deduplicated Route sheet + route browser (UP/DOWN + variant selector + stop timeline + timetable), RAPTOR Journey Planner (direct + 1-transfer, <=600 m walk, <=30 min transfer wait, fares, map preview), dedicated Fare Calculator + Fare Chart (informational only), English/ಕನ್ನಡ toggle, Home/Work/Favorites/Recents, verified SOS/Helplines (`tel:` + location share), Feedback links, and Data & Coverage (`/api/stats`).
- **Additional Docs**: See [docs/sources.md](docs/sources.md), [docs/ux-reference.md](docs/ux-reference.md), [docs/ux-gap.md](docs/ux-gap.md), [docs/deploy-notes.md](docs/deploy-notes.md), and [docs/data-formats.md](docs/data-formats.md).

---

## Project Structure

```text
bmtc-live/
├── backend/
│   ├── config.py           # Environment-driven configuration
│   ├── db.py               # SQLite read layer (stops GeoJSON, FTS5 + fuzzy search, routes)
│   ├── live_poller.py      # 10s background poller, retries/jitter, disk snapshot, bad-row stats
│   ├── main.py             # FastAPI app (/api/* + Gzip + CORS + static dist serving)
│   ├── models.py           # Shared Bus model & config-driven BusType classifier
│   ├── prep.py             # Idempotent GTFS -> data/bmtc.db builder
│   ├── requirements.txt
│   └── tests/
│       └── test_api.py     # Search ranking, bbox filter, stale snapshot & bad-record tests
├── docs/
│   └── data-formats.md     # Verified live & GTFS field layouts
├── frontend/
│   ├── public/
│   │   ├── manifest.webmanifest
│   │   ├── sw.js           # App shell + /api/stops + /api/search offline/weak-network cache
│   │   ├── icon-192.svg
│   │   └── icon-512.svg
│   ├── src/
│   │   ├── api/client.ts   # Abortable fetch wrappers + error handling
│   │   ├── config.ts       # Single frontend config file (VITE_* env vars)
│   │   ├── map/            # busLayer, stopsLayer, routeLayer, userLocation
│   │   ├── types/          # Shared Bus/BusType & API response types
│   │   ├── ui/             # searchBar, statusBanner, stopCard, legend
│   │   ├── main.ts
│   │   └── styles.css
│   ├── index.html
│   ├── package.json
│   └── vite.config.ts
├── shared/
│   └── bus_types.json      # Single canonical BusType enum, colors, and mapping rules
├── gtfs/                   # Static GTFS text files (not committed)
├── data/                   # Generated bmtc.db & live_snapshot.json (not committed)
├── .env.example
├── Dockerfile
└── README.md
```

---

## 1. Local Setup

### Prerequisites
- Python 3.11+
- Node.js 20+ and npm

### Build the SQLite Database (`data/bmtc.db`)
Place GTFS files in `./gtfs/` (or download `https://maps.reclaim.city/gtfs/bengaluru.zip` and extract into `./gtfs/`), then run:

```bash
python -m venv .venv
# Windows PowerShell:
.\.venv\Scripts\Activate.ps1
# macOS/Linux:
# source .venv/bin/activate

pip install -r backend/requirements.txt
python -m backend.prep
```

`prep.py` reads `stop_times.txt` in 50,000-row chunks, simplifies only trip-used `shapes.txt` geometries (~10 m tolerance), builds FTS5 prefix search tables, and atomically replaces `data/bmtc.db`.

### Install Frontend Dependencies
```bash
cd frontend
npm install
```

---

## 2. Running Locally (One Command Each)

1. **Backend** (from repo root):
   ```bash
   uvicorn backend.main:app --host 0.0.0.0 --port 8000 --reload
   ```
2. **Frontend** (from `frontend/`):
   ```bash
   npm run dev
   ```
   Open `http://localhost:5173`. Vite proxies `/api/*` to `http://127.0.0.1:8000` (override with `VITE_DEV_PROXY_TARGET`).

### Configuration
All settings live in environment variables (see `.env.example`) and two single config entry points:
- Backend: `backend/config.py` (`BMTC_DB_PATH`, `BMTC_LIVE_VEHICLES_URL`, `BMTC_POLL_INTERVAL_SECONDS`, `BMTC_CORS_ORIGINS`, etc.)
- Frontend: `frontend/src/config.ts` (`VITE_API_BASE_URL`, `VITE_TILE_STYLE_URL`, `VITE_POLL_INTERVAL_MS`)

To switch basemap provider (e.g. Protomaps or MapTiler), set `VITE_TILE_STYLE_URL` in `.env` without editing application code.

---

## 3. Testing on a Real Phone (HTTPS Required for Geolocation)

Mobile browsers block `navigator.geolocation` and Service Workers on insecure `http://<LAN-IP>` URLs. Always test over HTTPS using a tunnel:

- **Cloudflare Tunnel (no account needed for quick tunnel)**:
  ```bash
  cloudflared tunnel --url http://localhost:5173
  ```
- **ngrok**:
  ```bash
  ngrok http 5173
  ```
Open the generated `https://...` URL on your phone browser to test touch layout, "Locate me" GPS accuracy circle, and "Add to Home Screen".

*(When using Vite dev server behind a tunnel, if the tunnel host header is rejected, run `npx vite --host --port 5173` or test against the production FastAPI server on port `8000` after `npm run build`.)*

---

## 4. Refreshing GTFS Data

1. Download the updated `bengaluru.zip` into `gtfs/` and extract:
   ```bash
   curl -L https://maps.reclaim.city/gtfs/bengaluru.zip -o gtfs/bengaluru.zip
   python -m zipfile -e gtfs/bengaluru.zip gtfs/
   ```
2. Re-run the idempotent prep script (safe while the server is running; it writes `bmtc.db.tmp` and atomically replaces `bmtc.db`):
   ```bash
   python -m backend.prep
   ```
3. Restart the backend (or wait for its cache mtime check to reload routes/stops).

---

## 5. Production Deployment (Docker + HTTPS)

The provided `Dockerfile` builds the Vite frontend and serves it directly from FastAPI on port `8000` with `/api/health` configured as the container `HEALTHCHECK`.

### Build & Run Locally with Docker
```bash
docker build -t bmtc-live .
docker run -p 8000:8000 -v $(pwd)/data:/data bmtc-live
```

### Deploy Options (with automatic HTTPS)
- **Production Safety Guard (`VITE_MODEL_SET`)**: Public builds (`npm run build`, Vercel, Docker) enforce `VITE_MODEL_SET=original` and run `scripts/check_no_private_assets.mjs` to fail if any `models-private/` or `models-private-lod/` assets exist in `dist/`. Never commit secrets in `VITE_*` variables.
- **Deploy Modes**:
  - **Recommended Hybrid (Full Features)**: Always-on backend (`fly.toml` + `Dockerfile` + `/data/bmtc.db` on Fly.io `bom` ~$7/mo) + Vercel frontend ([vercel.json](vercel.json), `bom1`) with `VITE_API_BASE=https://your-backend.fly.dev` and `BMTC_CORS_ORIGINS=https://your-app.vercel.app`.
  - **Standalone Vercel Live Proxy**: Even without an external backend, Vercel serves `api/live_proxy.py` (`/api/live-proxy` with 5s CDN cache) + browser direct CORS fallback (`reclaim.city/rt/*`) + IndexedDB stale cache (`docs/deploy-notes.md`), using `shared/routes_lookup.json.gz` so route numbers never show raw IDs.
  - **Free Uptime Checks**: [.github/workflows/uptime-check.yml](.github/workflows/uptime-check.yml) checks HTML, `/api/health`, `/api/live-proxy`, and scans for raw ID leaks every 15 minutes (`python scripts/smoke_test.py`).
- **Fly.io**:
  1. `fly launch --no-deploy` (uses `Dockerfile`, internal port `8000`, health check `/api/health`).
  2. Create a persistent volume for `bmtc.db`: `fly volumes create bmtc_data --size 2 --region bom` and mount at `/data` in `fly.toml`.
  3. Upload `data/bmtc.db` (or run `prep.py` in a one-off machine) and `fly deploy`.
- **Render**:
  1. Create a Web Service from repo using `Dockerfile`.
  2. Attach a Persistent Disk mounted at `/data`, set Health Check Path to `/api/health`.
- **VPS + Caddy**:
  1. Run the Docker container bound to `127.0.0.1:8000` with `-v /srv/bmtc/data:/data`.
  2. Put Caddy in front (`yourdomain.com { reverse_proxy 127.0.0.1:8000 }`) for automatic Let's Encrypt HTTPS.

---

## 6. Running Tests

```bash
pytest backend/tests
```
