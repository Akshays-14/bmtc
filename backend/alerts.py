"""External webhook alerting hook for feed staleness, bus drops, error spikes, and disk usage."""

from __future__ import annotations

import logging
import shutil
import time
from pathlib import Path
from typing import Any, Awaitable, Callable

import httpx

logger = logging.getLogger("bmtc.alerts")

AlertSenderFn = Callable[[str, dict[str, Any]], Awaitable[None]]


class AlertManager:
    """Evaluates operational thresholds and dispatches throttled webhook alerts."""

    def __init__(
        self,
        *,
        webhook_url: str = "",
        cooldown_seconds: float = 300.0,
        sender: AlertSenderFn | None = None,
    ) -> None:
        self.webhook_url = webhook_url.strip()
        self.cooldown_seconds = max(10.0, float(cooldown_seconds))
        self._sender = sender
        self._last_sent: dict[str, float] = {}
        self.recent_alerts: list[dict[str, Any]] = []
        self._baseline_hour_max: int = 0
        self._baseline_window_start: float = 0.0

    async def _send_payload(self, payload: dict[str, Any]) -> bool:
        self.recent_alerts.insert(0, payload)
        if len(self.recent_alerts) > 25:
            del self.recent_alerts[25:]

        logger.warning(
            "ops_alert key=%s severity=%s message=%s",
            payload["alert"],
            payload["severity"],
            payload["message"],
        )

        if not self.webhook_url and self._sender is None:
            return False

        try:
            if self._sender is not None:
                await self._sender(self.webhook_url, payload)
            else:
                async with httpx.AsyncClient(timeout=5.0) as client:
                    resp = await client.post(
                        self.webhook_url,
                        json={
                            "text": f"[BMTC Live] {payload['severity'].upper()}: {payload['message']}",
                            **payload,
                        },
                    )
                    resp.raise_for_status()
            return True
        except Exception as exc:
            logger.warning("alert_webhook_failed key=%s error=%s", payload["alert"], exc)
            return False

    async def maybe_fire(
        self,
        key: str,
        *,
        severity: str,
        message: str,
        details: dict[str, Any] | None = None,
        now_epoch: float | None = None,
    ) -> bool:
        now_ep = float(now_epoch if now_epoch is not None else time.time())
        prev = self._last_sent.get(key, 0.0)
        if now_ep - prev < self.cooldown_seconds:
            return False
        self._last_sent[key] = now_ep
        payload = {
            "alert": key,
            "severity": severity,
            "message": message,
            "details": details or {},
            "timestamp": int(round(now_ep)),
        }
        await self._send_payload(payload)
        return True

    async def evaluate(
        self,
        *,
        age_seconds: float | None,
        bus_count: int,
        consecutive_failures: int,
        recent_error_rate: float,
        data_dir: Path,
        now_epoch: float | None = None,
    ) -> list[str]:
        now_ep = float(now_epoch if now_epoch is not None else time.time())
        fired: list[str] = []

        if now_ep - self._baseline_window_start > 3600.0:
            self._baseline_window_start = now_ep
            self._baseline_hour_max = bus_count
        elif bus_count > self._baseline_hour_max:
            self._baseline_hour_max = bus_count

        if age_seconds is not None and age_seconds > 120.0:
            if await self.maybe_fire(
                "feed_stale",
                severity="critical",
                message=f"Live bus feed stale ({age_seconds:.0f}s old)",
                details={"age_seconds": age_seconds},
                now_epoch=now_ep,
            ):
                fired.append("feed_stale")

        if (
            self._baseline_hour_max >= 50
            and bus_count < self._baseline_hour_max * 0.5
            and consecutive_failures == 0
        ):
            if await self.maybe_fire(
                "bus_count_drop",
                severity="warning",
                message=f"Tracked buses dropped >50% ({bus_count} vs 1h peak {self._baseline_hour_max})",
                details={"bus_count": bus_count, "hour_peak": self._baseline_hour_max},
                now_epoch=now_ep,
            ):
                fired.append("bus_count_drop")

        if consecutive_failures >= 3 or recent_error_rate >= 0.6:
            if await self.maybe_fire(
                "error_rate_spike",
                severity="critical",
                message=f"Upstream live feed errors spiking (consecutive={consecutive_failures}, error_rate={recent_error_rate:.0%})",
                details={
                    "consecutive_failures": consecutive_failures,
                    "recent_error_rate": round(recent_error_rate, 2),
                },
                now_epoch=now_ep,
            ):
                fired.append("error_rate_spike")

        try:
            target = data_dir if data_dir.exists() else Path(".")
            usage = shutil.disk_usage(target)
            free_gb = usage.free / (1024**3)
            free_pct = (usage.free / usage.total) * 100.0 if usage.total else 100.0
            if free_gb < 1.0 or free_pct < 8.0:
                if await self.maybe_fire(
                    "disk_low",
                    severity="critical",
                    message=f"Disk space low: {free_gb:.2f} GB free ({free_pct:.1f}%)",
                    details={"free_gb": round(free_gb, 2), "free_pct": round(free_pct, 1)},
                    now_epoch=now_ep,
                ):
                    fired.append("disk_low")
        except Exception:
            pass

        return fired
