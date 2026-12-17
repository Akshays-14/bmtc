"""Normalized bus, ETA, and service status models + config-driven BusType classifier."""

from __future__ import annotations

import json
import logging
from enum import Enum
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

logger = logging.getLogger(__name__)


class BusType(str, Enum):
    ORDINARY = "ordinary"
    OLD_NON_LOWFLOOR = "old_non_lowfloor"
    LOW_FLOOR = "low_floor"
    AC_VOLVO = "ac_volvo"
    ELECTRIC = "electric"
    VAYU_VAJRA = "vayu_vajra"
    VAJRA = "vajra"
    FEEDER = "feeder"
    UNKNOWN = "unknown"


class EtaLabel(str, Enum):
    LIVE = "LIVE"
    ESTIMATED = "ESTIMATED"
    SCHEDULED = "SCHEDULED"


class ServiceStatus(str, Enum):
    IN_SERVICE = "in_service"
    WAITING = "waiting"
    OUT_OF_SERVICE = "out_of_service"


class UpcomingStopEta(BaseModel):
    stop_id: str
    stop_name: str
    stop_name_kn: str | None = None
    stop_sequence: int | None = None
    eta_seconds: int
    eta_label: EtaLabel
    stops_away: int | None = None
    distance_along_m: int | None = None


class Bus(BaseModel):
    vehicle_no: str
    route_no: str | None = None
    route_id: str | None = None
    route_long_name: str | None = None
    trip_id: str | None = None
    direction_id: int | None = None
    lat: float
    lon: float
    heading: float | None = None
    speed: float | None = None
    updated_at: str
    fix_timestamp: int = 0
    fix_age_seconds: int = 0
    stale_fix: bool = False
    bus_type: BusType
    tags: list[str] = Field(default_factory=list)
    service_status: ServiceStatus = ServiceStatus.IN_SERVICE
    in_service: bool = True
    next_stop_id: str | None = None
    next_stop_name: str | None = None
    next_stop_eta_seconds: int | None = None
    nearest_stop_id: str | None = None
    nearest_stop_sequence: int | None = None
    eta_label: EtaLabel | None = None
    eta_status: str = "ETA unavailable"
    upcoming_stops: list[UpcomingStopEta] = Field(default_factory=list)
    depot: str | None = None
    operator: str | None = None
    source: str = "reclaim_primary"
    destination: str = "Not available"
    destination_kn: str | None = None
    model_id: str = "city-ordinary"


class BusTypeClassifier:
    """Derives BusType, normalized tags, and in-service status from shared/bus_types.json."""

    def __init__(self, config_path: Path) -> None:
        with open(config_path, "r", encoding="utf-8") as f:
            cfg: dict[str, Any] = json.load(f)

        self.bus_types: dict[str, dict[str, Any]] = cfg["bus_types"]
        self.service_map: dict[str, dict[str, Any]] = {
            k.strip().lower(): v for k, v in cfg.get("service_map", {}).items()
        }
        self.flag_service_map: dict[str, dict[str, Any]] = cfg.get(
            "flag_service_map", {}
        )
        self.flag_tag_map: dict[str, str] = cfg.get("flag_tag_map", {})
        self.known_status_flags: set[str] = set(cfg.get("known_status_flags", []))
        self.out_of_service_flags: set[str] = set(
            cfg.get("out_of_service_flags", ["n", "p", "D"])
        )
        self.out_of_service_statuses: set[str] = set(
            cfg.get("out_of_service_statuses", ["in_depot", "no_trip"])
        )
        self._logged_unrecognized: set[str] = set()

    def _log_once(self, key: str, message: str, *args: Any) -> None:
        if key not in self._logged_unrecognized:
            self._logged_unrecognized.add(key)
            logger.warning(message, *args)

    def determine_service_status(
        self,
        info: dict[str, Any] | None,
        flags: str,
        has_route: bool,
    ) -> ServiceStatus:
        info = info or {}
        raw_status = info.get("status")
        if isinstance(raw_status, str) and raw_status in self.out_of_service_statuses:
            return ServiceStatus.OUT_OF_SERVICE
        if any(ch in self.out_of_service_flags for ch in (flags or "")):
            return ServiceStatus.OUT_OF_SERVICE
        if not has_route and info.get("trip") == "none":
            return ServiceStatus.OUT_OF_SERVICE
        if raw_status == "waiting_for_next_trip" or "u" in (flags or ""):
            return ServiceStatus.WAITING
        return ServiceStatus.IN_SERVICE

    def classify(
        self, info: dict[str, Any] | None, flags: str = ""
    ) -> tuple[BusType, list[str]]:
        info = info or {}
        tags: set[str] = set()
        matched_service: dict[str, Any] | None = None
        unrecognized_service = False
        unrecognized_flag = False

        for attr in ("ac", "electric", "low_floor"):
            if info.get(attr) is True:
                tags.add(attr)

        raw_service = info.get("service")
        if isinstance(raw_service, str) and raw_service.strip():
            norm_service = raw_service.strip().lower()
            if norm_service in self.service_map:
                matched_service = self.service_map[norm_service]
                tags.update(matched_service.get("tags", []))
            else:
                unrecognized_service = True
                self._log_once(
                    f"service:{norm_service}",
                    "Unrecognized vehicles_info service value: %r (mapped to unknown)",
                    raw_service,
                )

        for ch in flags or "":
            if ch in self.flag_tag_map:
                tags.add(self.flag_tag_map[ch])
            elif ch in self.flag_service_map:
                entry = self.flag_service_map[ch]
                if matched_service is None:
                    matched_service = entry
                tags.update(entry.get("tags", []))
            elif ch not in self.known_status_flags:
                unrecognized_flag = True
                self._log_once(
                    f"flag:{ch}",
                    "Unrecognized live flag character: %r",
                    ch,
                )

        bus_type = self._resolve_type(
            matched_service=matched_service,
            tags=tags,
            info=info,
            unrecognized_service=unrecognized_service,
            unrecognized_flag=unrecognized_flag,
        )
        default_tags = self.bus_types.get(bus_type.value, {}).get(
            "default_tags", []
        )
        tags.update(default_tags)
        return bus_type, sorted(tags)

    def infer_route_bus_type(self, route_short_name: str, route_desc: str) -> BusType:
        """Infer expected BusType from static GTFS route_short_name / route_desc."""
        desc = (route_desc or "").lower()
        short = (route_short_name or "").upper()
        if "vayu vajra" in desc or short.startswith("KIA"):
            return BusType.VAYU_VAJRA
        if "vajra" in desc or short.startswith("V-"):
            return BusType.VAJRA
        if short.startswith("MF"):
            return BusType.FEEDER
        return BusType.ORDINARY

    @staticmethod
    def _resolve_type(
        matched_service: dict[str, Any] | None,
        tags: set[str],
        info: dict[str, Any],
        unrecognized_service: bool,
        unrecognized_flag: bool,
    ) -> BusType:
        if unrecognized_service:
            return BusType.UNKNOWN

        if matched_service is not None:
            candidate = BusType(matched_service["bus_type"])
            if candidate in (
                BusType.VAYU_VAJRA,
                BusType.VAJRA,
                BusType.FEEDER,
            ):
                return candidate

        if "electric" in tags:
            return BusType.ELECTRIC
        if "ac" in tags:
            return BusType.AC_VOLVO
        if "low_floor" in tags:
            return BusType.LOW_FLOOR
        if (
            info.get("low_floor") is False
            and not unrecognized_flag
            and (
                matched_service is None
                or matched_service.get("bus_type") == BusType.ORDINARY.value
            )
        ):
            return BusType.OLD_NON_LOWFLOOR

        if matched_service is not None:
            return BusType(matched_service["bus_type"])

        if unrecognized_flag:
            return BusType.UNKNOWN

        return BusType.ORDINARY


def _stable_hash_u32(text: str) -> int:
    """Deterministic FNV-1a 32-bit hash for reproducible visual variant assignment."""
    h = 0x811C9DC5
    for ch in text:
        h ^= ord(ch)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


class BusModelResolver:
    """Deterministic BusType + explicit service text -> 3D model_id mapper (original & private sets)."""

    def __init__(self, config_path: Path | None = None, model_set: str = "original") -> None:
        self.model_set = "private" if str(model_set).strip().lower() == "private" else "original"
        if config_path is None or not config_path.exists():
            self.default_model = "ordinary-bs4" if self.model_set == "private" else "city-ordinary"
            self.by_bus_type: dict[str, str] = (
                {
                    "ordinary": "ordinary-bs4",
                    "old_non_lowfloor": "ordinary-bs4",
                    "low_floor": "sarige-bs6",
                    "feeder": "sarige-bs6",
                    "vajra": "vajra-volvo",
                    "ac_volvo": "vajra-volvo",
                    "vayu_vajra": "vayuvajra-ev",
                    "electric": "tata-ev",
                    "unknown": "ordinary-bs4",
                }
                if self.model_set == "private"
                else {
                    "ordinary": "city-ordinary",
                    "old_non_lowfloor": "city-ordinary",
                    "low_floor": "city-lowfloor",
                    "feeder": "city-lowfloor",
                    "vajra": "ac-coach",
                    "ac_volvo": "ac-coach",
                    "vayu_vajra": "airport-ev",
                    "electric": "ev-12m",
                    "unknown": "city-ordinary",
                }
            )
            self.hash_pools: dict[str, list[str]] = (
                {
                    "ordinary": ["ordinary-bs4", "sarige-bs6"],
                    "old_non_lowfloor": ["ordinary-bs4", "sarige-bs6"],
                    "unknown": ["ordinary-bs4", "sarige-bs6"],
                    "electric": ["tata-ev", "astra-switch"],
                }
                if self.model_set == "private"
                else {}
            )
            return

        with open(config_path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        sets = cfg.get("sets") or {}
        set_cfg = sets.get(self.model_set) or cfg
        self.default_model = str(
            set_cfg.get("default_model") or cfg.get("default_model") or "city-ordinary"
        )
        self.by_bus_type = {
            str(k): str(v) for k, v in (set_cfg.get("by_bus_type") or cfg.get("by_bus_type") or {}).items()
        }
        self.hash_pools = {
            str(k): [str(m) for m in v]
            for k, v in (set_cfg.get("hash_pools") or {}).items()
            if isinstance(v, list) and v
        }

    def resolve(
        self,
        bus_type: BusType,
        info: dict[str, Any] | None = None,
        flags: str = "",
        vehicle_no: str = "",
    ) -> str:
        pool = self.hash_pools.get(bus_type.value)
        if pool:
            if vehicle_no.strip():
                return pool[_stable_hash_u32(vehicle_no.strip().upper()) % len(pool)]
            return pool[0]

        if bus_type == BusType.UNKNOWN:
            return self.by_bus_type.get("unknown", self.default_model)

        return self.by_bus_type.get(bus_type.value, self.default_model)
