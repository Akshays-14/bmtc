# Stage 1: Build Vite + TypeScript frontend (stamps sw.js build hash)
FROM node:22-alpine AS frontend-builder
WORKDIR /app

COPY shared ./shared
COPY scripts/check_no_private_assets.mjs ./scripts/check_no_private_assets.mjs
COPY frontend/package.json frontend/package-lock.json* ./frontend/
WORKDIR /app/frontend
RUN npm ci --no-audit --no-fund || npm install --no-audit --no-fund

COPY frontend ./
ARG VITE_MODEL_SET=original
ARG VITE_TILE_STYLE_URL=https://tiles.openfreemap.org/styles/liberty
ARG VITE_POLL_INTERVAL_MS=10000
ARG VITE_ENABLE_ALERTS=true
ENV VITE_MODEL_SET=${VITE_MODEL_SET}
ENV VITE_TILE_STYLE_URL=${VITE_TILE_STYLE_URL}
ENV VITE_POLL_INTERVAL_MS=${VITE_POLL_INTERVAL_MS}
ENV VITE_ENABLE_ALERTS=${VITE_ENABLE_ALERTS}
RUN node ../scripts/check_no_private_assets.mjs --check-context /app && npm run build

# Stage 2: Minimal non-root Python FastAPI backend + built frontend
FROM python:3.12-slim AS runtime
WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    BMTC_ENV=production \
    BMTC_ENABLE_DEBUG_ENDPOINTS=false \
    BMTC_DB_PATH=/data/bmtc.db \
    BMTC_SNAPSHOT_PATH=/data/live_snapshot.json \
    BMTC_ETA_LOG_PATH=/data/eta_log.db \
    BMTC_HISTORY_DB_PATH=/data/history.db \
    BMTC_LOG_DIR=/app/logs \
    BMTC_BUS_TYPES_PATH=/app/shared/bus_types.json \
    BMTC_HELPLINES_PATH=/app/shared/helplines.json \
    BMTC_FARES_FALLBACK_PATH=/app/shared/fares_fallback.json \
    BMTC_FRONTEND_DIST=/app/frontend/dist

COPY backend/requirements.txt ./backend/requirements.txt
RUN pip install --no-cache-dir -r backend/requirements.txt

COPY shared ./shared
COPY backend ./backend
COPY --from=frontend-builder /app/frontend/dist ./frontend/dist

RUN useradd --create-home --uid 10001 appuser && \
    mkdir -p /data /app/logs && \
    chown -R appuser:appuser /data /app /app/logs

USER appuser

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=4)"

CMD ["uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8000"]
