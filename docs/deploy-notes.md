# Deployment Notes: Shipping the 426 MB `bmtc.db`, Always-On Hosting & Backups

## 1. Database & Artifact Footprint
- `data/bmtc.db`: **~426 MB** (`2,273,542` `stop_times`, `4,076,274` `fare_rules`, `800,794` simplified shape points, FTS5 indexes, `76,675` `planner_trips` blobs; WAL mode enabled).
- `data/eta_log.db` + `data/history.db`: runtime telemetry databases (`history.db` bounded by `BMTC_HISTORY_RETENTION_DAYS=14` and `BMTC_HISTORY_MAX_MB=250`).
- `gtfs/` raw files (~432 MB uncompressed) are excluded via `.dockerignore` and never bundled into the production image.

---

## 2. Shipping `bmtc.db` (Volume vs Build-at-Deploy)

| Strategy | Pros | Cons | Recommendation |
|---|---|---|---|
| **Option A: Persistent Volume + `refresh_gtfs` (Recommended)** | Fast container deploys (~30s), zero image bloat, atomic zero-downtime DB refresh & rollback | Requires 2 GB volume mounted at `/data` | **Best for Fly.io, Render, or VPS** |
| **Option B: Build in Docker Stage** | Self-contained immutable image | Image >550 MB; downloads zip during build | Useful on stateless hosts without volumes |
| **Option C: `scp` / `fly sftp` Upload** | Zero remote build CPU | Uploads 426 MB over local uplink | Fallback if remote host blocks GTFS zip fetch |

---

## 3. Recommended Production Host: Fly.io (`bom` Mumbai Region)

Verified Fly.io pricing (checked **2026-12-14**, source: `https://fly.io/docs/about/pricing/`):
- **Compute (`shared-cpu-1x`, 1 GB RAM, running 24/7 — `min_machines_running = 1`)**: **~$6.70 / month**
  *(Alternative: `shared-cpu-1x` + 512 MB RAM is ~$3.69/mo; 1 GB RAM provides safer headroom for SQLite `mmap_size` + 400 concurrent users.)*
- **Persistent Volume (`bmtc_data`, 2 GB at $0.15/GB/month)**: **~$0.30 / month**
- **Volume Snapshots (first 10 GB/mo free, daily automatic)**: **$0.00 / month**
- **Shared IPv4 + IPv6 + managed Let's Encrypt HTTPS TLS**: **$0.00 / month**
- **India Bandwidth Egress**: **$0.12 / GB** (after ~1.5 MB initial app/stops cache per returning PWA user; `/api/live` viewport is ~70 KB gzipped).
- **Expected total fixed monthly cost**: **~$7.00 / month** (+ egress based on active traffic).

> **Critical Always-On Rule**: Never enable `auto_stop_machines` (`min_machines_running = 1`), otherwise Fly suspends the container when idle and stops the server-side 10 s live poller, ETA accuracy tracker, and history sampler.

### `fly.toml` Configuration Summary
```toml
app = "bmtc-live-web"
primary_region = "bom"

[env]
  BMTC_ENV = "production"
  BMTC_ENABLE_DEBUG_ENDPOINTS = "false"
  BMTC_CORS_ORIGINS = "https://bmtc-live-web.fly.dev"

[http_service]
  internal_port = 8000
  force_https = true
  auto_stop_machines = "off"
  min_machines_running = 1

[[mounts]]
  source = "bmtc_data"
  destination = "/data"

[[http_service.checks]]
  grace_period = "20s"
  interval = "30s"
  method = "GET"
  path = "/api/health"
  timeout = "5s"
```

### Exact Deploy & Data Initialization Commands
```bash
# 1. Create app & 2 GB persistent volume in Mumbai (bom)
fly launch --no-deploy --name bmtc-live-web --region bom
fly volumes create bmtc_data --size 2 --region bom

# 2. Set production secrets / alert webhook (optional)
fly secrets set BMTC_ALERT_WEBHOOK_URL="https://discord.com/api/webhooks/..."

# 3. Deploy non-root multi-stage container (auto HTTPS on *.fly.dev)
fly deploy

# 4. Initialize / refresh /data/bmtc.db atomically inside volume:
fly ssh console -C "python -m backend.refresh_gtfs --zip-url https://maps.reclaim.city/gtfs/bengaluru.zip --db-path /data/bmtc.db"

# 5. Optional custom domain + HTTPS certificate:
fly certs add buses.example.com

# 6. Verify deployment via smoke test:
python scripts/smoke_test.py --base-url https://bmtc-live-web.fly.dev
```

---

## 4. Backup & Tested Restore Procedure
Fly.io automatically takes daily volume snapshots, and you can also pull an online consistent SQLite backup without stopping the server:

```bash
# Consistent online backup from inside container/VPS (SQLite backup API):
python -c "import sqlite3; src=sqlite3.connect('file:/data/bmtc.db?mode=ro', uri=True); dst=sqlite3.connect('/data/bmtc.backup.db'); src.backup(dst); dst.close(); src.close()"
python -c "import sqlite3; src=sqlite3.connect('file:/data/history.db?mode=ro', uri=True); dst=sqlite3.connect('/data/history.backup.db'); src.backup(dst); dst.close(); src.close()"

# Restore / rollback static DB in 1 atomic command:
python -m backend.refresh_gtfs --db-path /data/bmtc.db --rollback
```

Also tested locally via `docker-compose up --build` ([Dockerfile](../Dockerfile), [docker-compose.yml](../docker-compose.yml)) using mounted `./data` and `./logs` volumes and a non-root UID `10001`.

---

## 5. Recommended Production Split Architecture: Vercel Frontend + Always-On Backend (`1B`)

As proven in [docs/deploy-diagnosis.md](deploy-diagnosis.md), standalone Vercel Serverless cannot host a 426 MB SQLite database or run a 24/7 background live poller. Use the following split architecture:

### Primary Architecture (Implemented)
- **Frontend (`Vercel`, Mumbai `bom1` CDN)**: Serves Vite PWA assets + `/api/live-proxy` ([api/live_proxy.py](../api/live_proxy.py)) with short CDN caching (`s-maxage=5, stale-while-revalidate=15, stale-if-error=300`) and security/cache headers in [vercel.json](../vercel.json). Builds strictly with `VITE_MODEL_SET=original` and `scripts/check_no_private_assets.mjs`.
- **Always-On Backend (`Fly.io bom`, Render, or VPS)**: Runs `Dockerfile` + `fly.toml` (`min_machines_running = 1`, `auto_stop_machines = "off"`) with `/data/bmtc.db` on a persistent 2 GB volume, background 10 s live poller, RAPTOR planner, ETA accuracy logger, and bounded `history.db`.
- **Browser Reliability Chain**: Frontend fetches: `(1)` `VITE_API_BASE/api/live` -> `(2)` Vercel `/api/live-proxy` -> `(3)` CORS-enabled browser direct `reclaim.city/bengaluru/rt/vehicle_positions.json` + `vehicles_info.json` + `/assets/routes-lookup.json` -> `(4)` IndexedDB stale snapshot.

#### Step-by-Step Deployment Commands
```bash
# A. Deploy always-on backend on Fly.io (Mumbai bom, ~$7.00/mo: $6.70 VM + $0.30 volume)
fly launch --no-deploy --copy-config   # uses fly.toml
fly volumes create bmtc_data --size 2 --region bom
fly deploy
fly sftp put data/bmtc.db /data/bmtc.db   # upload 426 MB SQLite DB (or run refresh_gtfs via ssh)

# B. Point Vercel frontend to backend (Vercel Dashboard -> Settings -> Environment Variables)
# VITE_API_BASE=https://bmtc-live-web.fly.dev
# VITE_MODEL_SET=original
# Never expose secrets in VITE_* variables.

# C. Verify live deployment & uptime workflow
python scripts/smoke_test.py --base-url https://bmtc-live-web.fly.dev --frontend-url https://bmtc-theta.vercel.app
```

### Documented Alternative: Static-First Vercel Only (No External Backend)
If zero external server cost ($0/mo Vercel Hobby) is desired:
1. Build pre-exported static JSON chunks into CDN/R2 (`stops.geojson`, per-route JSON bundles, compact stop search trie/trigram JSON, simplified timetables) and serve `/api/live-proxy` via Vercel edge/serverless.
2. **What would be lost**: Dynamic 1-transfer RAPTOR journey planner across 76k trips / 2.27M `stop_times`, server-side stage-pair fare lookup over 4.07M rules, live trip-matching/ETA estimation (`eta_log.db`), `history.db` position sampling & feed-uptime alerting, and server rate limiting across all users.

---

## 6. Private Model Repo Hygiene & Uptime Monitoring (`1E.3`, `1E.5`)
- **Production Safety Guard**: `models-private/` and `models-private-lod/` are listed in `.gitignore`, `.vercelignore`, and `.dockerignore`, and blocked during `npm run build` by [scripts/check_no_private_assets.mjs](../scripts/check_no_private_assets.mjs).
- **Auditing Git History Before Pushing**: This workspace currently has no `.git/` directory (`NO_LOCAL_GIT_DIR`). Before pushing or cleaning an external GitHub clone, run:
  ```bash
  git ls-files "*models-private*"
  git log --all --stat -- "*models-private*" "*ordinary-bs4*" "*sarige-bs6*" "*vajra-volvo*" "*vayuvajra-ev*" "*tata-ev*" "*astra-switch*"
  ```
  If any private GLB ever appeared in git history, purge it before deploying publicly:
  ```bash
  pip install git-filter-repo
  git filter-repo --invert-paths --path-glob "frontend/public/assets/models-private/*" --path-glob "frontend/public/assets/models-private-lod/*" --force
  git push --force --all
  ```
- **Free Uptime Monitoring**: [.github/workflows/uptime-check.yml](../.github/workflows/uptime-check.yml) runs `scripts/smoke_test.py` every 15 minutes against Vercel frontend + backend `/api/health` (optional external ping: BetterStack / UptimeRobot free HTTP monitor hitting `/api/health`).
