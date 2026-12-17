"""Security helpers: per-IP rate limiting, structured JSON log formatting + rotation."""

from __future__ import annotations

import contextvars
import json
import logging
import math
import threading
import time
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import Any

request_id_var: contextvars.ContextVar[str] = contextvars.ContextVar(
    "request_id", default="-"
)


class JsonLogFormatter(logging.Formatter):
    """Formats every log record as a compact single-line JSON object with request_id."""

    def format(self, record: logging.LogRecord) -> str:
        record.message = record.getMessage()
        payload: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, tz=timezone.utc)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z"),
            "level": record.levelname,
            "logger": record.name,
            "request_id": request_id_var.get("-"),
            "msg": record.message,
        }
        if record.exc_info:
            payload["exc"] = self.formatException(record.exc_info)
        return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


def configure_structured_logging(log_dir: Path | None = None) -> None:
    """Configure root logger with structured JSON console output and optional rotating file."""
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    fmt = JsonLogFormatter()

    has_rotating = False
    for h in root.handlers:
        if type(h).__name__ == "LogCaptureHandler":
            continue
        h.setFormatter(fmt)
        if isinstance(h, RotatingFileHandler):
            has_rotating = True

    if not root.handlers:
        stream_h = logging.StreamHandler()
        stream_h.setFormatter(fmt)
        root.addHandler(stream_h)

    if log_dir is not None and not has_rotating:
        try:
            log_dir.mkdir(parents=True, exist_ok=True)
            file_h = RotatingFileHandler(
                log_dir / "bmtc.log",
                maxBytes=5 * 1024 * 1024,
                backupCount=3,
                encoding="utf-8",
            )
            file_h.setFormatter(fmt)
            root.addHandler(file_h)
        except OSError:
            pass


class TokenBucketRateLimiter:
    """Per-IP token bucket rate limiter supporting per-endpoint rate & burst caps."""

    def __init__(self, limits_rpm: dict[str, tuple[int, int]]) -> None:
        # group -> (rpm, burst)
        self.limits = limits_rpm
        self._buckets: dict[tuple[str, str], tuple[float, float]] = {}
        self._lock = threading.Lock()

    def check(
        self, client_ip: str, group: str, now: float | None = None
    ) -> tuple[bool, int]:
        spec = self.limits.get(group)
        if spec is None or spec[0] <= 0:
            return True, 0

        rpm, burst = spec
        rate_per_sec = rpm / 60.0
        now_t = float(now if now is not None else time.monotonic())
        key = (client_ip or "unknown", group)

        with self._lock:
            if len(self._buckets) > 15000:
                cutoff = now_t - 300.0
                self._buckets = {
                    k: v for k, v in self._buckets.items() if v[1] >= cutoff
                }

            prev = self._buckets.get(key)
            if prev is None:
                tokens = float(burst)
            else:
                prev_tokens, prev_ts = prev
                elapsed = max(0.0, now_t - prev_ts)
                tokens = min(float(burst), prev_tokens + elapsed * rate_per_sec)

            if tokens >= 1.0:
                self._buckets[key] = (tokens - 1.0, now_t)
                return True, 0

            needed = 1.0 - tokens
            retry_after = max(1, int(math.ceil(needed / max(rate_per_sec, 0.01))))
            self._buckets[key] = (tokens, now_t)
            return False, retry_after
