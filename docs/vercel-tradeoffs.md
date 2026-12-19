# Vercel-Only Architecture Trade-offs & Cleanup (S6)

## Why Server-Only Code Was Removed
Vercel hosts static CDN assets and stateless Python Serverless Functions (2 GB RAM, 300s max duration, 500 MB unzipped Python bundle, ephemeral `/tmp`, zero background processes after response end; see `docs/vercel-limits.md`). Because no Fly.io / VPS / SQLite server is attached, daemon background workers and container manifests were removed and GTFS preparation moved to build-time tools.

## File Disposition
- Moved to `tools/` (dev/GTFS-refresh CLI only, excluded from Vercel function bundles):
  - `backend/prep.py` -> `tools/prep.py`
  - `backend/refresh_gtfs.py` -> `tools/refresh_gtfs.py`
- Deleted permanently (incompatible with stateless Vercel functions or no persistent daemon):
  - `Dockerfile`, `docker-compose.yml`, `fly.toml`, `.dockerignore`, `docs/deploy-notes.md`
  - `backend/history_logger.py`, `backend/history_report.py`
  - `backend/eta_tracker.py`, `backend/eta_report.py`
  - `backend/alerts.py` (webhook alerting)
  - `scripts/bench_stream_s2.py`, `frontend/src/api/liveStream.ts`
- Removed API endpoints:
  - `/api/live/stream` (long-lived SSE delta stream)
  - `/api/live/compact` (SSE cell-delta helper)

## Runtime Data Architecture (Approach A)
`backend/static_store.py` (`StaticDataStore`) loads prebuilt compressed artifacts from `api/_data/` (`core.bin.zlib`, `planner.bin.zlib`, `fares.bin.zlib`, `shapes.bin.zlib`, `meta.json` — `9.17 MB` total) directly in Python memory inside Vercel Functions when `VERCEL=1` or `data/bmtc.db` is absent, enabling `/api/search`, `/api/route/*`, `/api/timetable`, `/api/fare`, `/api/direct`, `/api/plan`, `/api/nearby`, `/api/stop/*/arrivals`, and `/api/bus/*` without shipping `bmtc.db` (426 MB).

Measured Approach A cold-load & planner latency (`scripts/build_static_data.py` artifacts, 20 corridors):
- Core load: `258.8 ms` (`RSS 184.1 MB`); full planner + fare + shapes load: `703.0 ms` (`RSS 218.3 MB` after 20 corridor queries)
- Plan latency across 20 Bengaluru corridors: `20/20` solved, `p50 = 49.0 ms`, `p95 = 91.7 ms`, `max = 91.7 ms`
- Live buses poll on demand (`ensure_fresh()`) on `/api/live` with Vercel CDN caching (`s-maxage=10, stale-while-revalidate=30, stale-if-error=300`) plus browser-direct reclaim.city + IndexedDB fallback.

## Trade-offs Accepted
1. **No server-side position history or persistent ETA observation DB**: `/api/stats` omits `eta_accuracy` and `history` metrics.
2. **No 3–5 s SSE delta push**: client polls `/api/live` every ~12 s (throttled under `navigator.connection.saveData`), reducing Vercel function invocations while dead-reckoning positions in the client animator.
3. **Cold start latency (~0.7 s worst-case for full planner)**: amortized on warm instances and edge-cached HTTP responses.
