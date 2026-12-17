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

## 5. GitHub -> Vercel Deployment (`vercel.json` + `api/index.py`)
The repository includes root [vercel.json](../vercel.json), [api/index.py](../api/index.py), and [requirements.txt](../requirements.txt) so importing the GitHub repository into Vercel builds and deploys cleanly:
- **Frontend build**: `cd frontend && npm ci && npm run build` builds `frontend/dist` (`models-private/` is blocked from production output by `scripts/check_no_private_assets.mjs`).
- **Serverless live fallback**: When `VERCEL=1`, [backend/config.py](../backend/config.py) switches writable paths (`snapshot`, `eta_log`, `history`, logs) to `/tmp/bmtc-live/` and uses on-demand live polling (`LiveFeedPoller.ensure_fresh()`) if no external backend URL is configured.
- **Standalone Vercel limitation**: Because `data/bmtc.db` (~447 MB) and `gtfs/` (~432 MB) are gitignored (over GitHub's 100 MB file limit) and Vercel functions have an ephemeral `/tmp` limit of 500 MB with no 24/7 background loop, standalone Vercel runs **live bus tracking, vehicle search, fare chart, and helplines**, while `/api/stops` and `/api/search` gracefully degrade without a DB.
- **Full-Stack Hybrid (Recommended)**: Deploy the backend container (`bmtc.db` + 24/7 poller + planner) on Fly.io/Render/VPS above, set **`VITE_API_BASE_URL=https://your-backend.fly.dev`** in Vercel Environment Variables, and set **`BMTC_CORS_ORIGINS=https://your-project.vercel.app`** on the backend.
