"""Normalized bus, ETA, and service status models + config-driven BusType classifier."""

from __future__ import annotations

import gzip
import json
import logging
import re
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
    plate_formatted: str = ""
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
    type_key: str = "ordinary"
    service_family: str = "regular"
    ac: bool = False
    powertrain: str = "not marked"
    low_floor: str = "not marked"
    raw_flags: str = ""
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
    model_verified: bool = False
    model_evidence: str = "service_default"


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

        raw_flags_clean = str(flags or "").strip()
        # Strip paired "hb" (undocumented collector suffix) before flag parsing
        effective_flags = re.sub(r"hb", "", raw_flags_clean)

        for ch in effective_flags:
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

    def classify_detailed(
        self,
        registration: str,
        info: dict[str, Any] | None,
        flags: str = "",
        *,
        has_route: bool = True,
    ) -> dict[str, Any]:
        """Return full normalized classifier fields shared with TypeScript."""
        info = info or {}
        raw_flags = str(flags or "").strip()
        bus_type, tags = self.classify(info, raw_flags)
        svc_status = self.determine_service_status(info, raw_flags, has_route=has_route)

        effective_flags = re.sub(r"hb", "", raw_flags)
        family_by_flag = {
            "K": "vayu_vajra",
            "V": "vajra",
            "X": "express",
            "F": "feeder",
            "B": "big_circle",
            "C": "chakra",
            "S": "callbus",
            "D": "depot",
            "Z": "special",
            "R": "v_ksrtc",
        }
        service_family = "regular"
        for ch in effective_flags:
            if ch in family_by_flag:
                service_family = family_by_flag[ch]
                break
        if service_family == "regular":
            raw_svc = str(info.get("service") or "").strip().lower()
            if "vayu vajra" in raw_svc:
                service_family = "vayu_vajra"
            elif "vajra" in raw_svc:
                service_family = "vajra"
            elif "express" in raw_svc:
                service_family = "express"
            elif "feeder" in raw_svc:
                service_family = "feeder"
            elif "big circle" in raw_svc:
                service_family = "big_circle"
            elif "chakra" in raw_svc:
                service_family = "chakra"
            elif "callbus" in raw_svc or "shuttle" in raw_svc:
                service_family = "callbus"
            elif "depot" in raw_svc:
                service_family = "depot"
            elif "special" in raw_svc or "darshana" in raw_svc:
                service_family = "special"
            elif "ksrtc" in raw_svc:
                service_family = "v_ksrtc"

        ac = bool("ac" in tags or bus_type in (BusType.VAJRA, BusType.VAYU_VAJRA, BusType.AC_VOLVO))
        powertrain = "electric" if ("electric" in tags or "e" in effective_flags or info.get("electric") is True) else "not marked"
        low_floor = (
            "low_floor"
            if ("low_floor" in tags or "l" in effective_flags or info.get("low_floor") is True)
            else ("non_low_floor" if info.get("low_floor") is False else "not marked")
        )
        if bus_type == BusType.ORDINARY and service_family == "express" and not ac:
            type_key = "express"
        else:
            type_key = bus_type.value

        return {
            "bus_type": bus_type,
            "tags": tags,
            "service_family": service_family,
            "ac": ac,
            "status": svc_status,
            "powertrain": powertrain,
            "low_floor": low_floor,
            "type_key": type_key,
            "raw_flags": raw_flags,
            "plate_formatted": format_registration_plate(registration),
        }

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


_KA_PLATE_RE = re.compile(r"^KA(\d{2})([A-Z]{1,3})(\d{4})$")


def format_registration_plate(registration: str) -> str:
    """Format e.g. KA51AJ8594 -> KA 51 AJ 8594 (regex ^KA(\\d{2})([A-Z]{1,3})(\\d{4})$)."""
    clean = re.sub(r"[^A-Z0-9]", "", (registration or "").upper())
    m = _KA_PLATE_RE.match(clean)
    if m:
        return f"KA {m.group(1)} {m.group(2)} {m.group(3)}"
    return clean


def _extract_ka_number(registration: str) -> int | None:
    m = _KA_PLATE_RE.match(re.sub(r"[^A-Z0-9]", "", (registration or "").upper()))
    if m:
        return int(m.group(3))
    m2 = re.search(r"(\d+)$", registration or "")
    return int(m2.group(1)) if m2 else None


def _evaluate_rule_against_csv(
    rule: dict[str, Any],
    csv_rows: list[tuple[str, str]],
    min_accuracy: float,
) -> bool:
    """Allow rule only if evidence is 'code' or 'ground_truth' and identified CSV matches >= threshold."""
    evidence = str(rule.get("evidence") or "").strip().lower()
    if evidence not in ("code", "ground_truth"):
        return False
    pat = re.compile(str(rule["pattern"]))
    min_num = rule.get("min_number")
    max_num = rule.get("max_number")
    target_model = str(rule.get("model") or "")
    matched = 0
    total = 0
    for reg, seen in csv_rows:
        if "not identified" in seen.lower() or not seen.strip():
            continue
        if not pat.match(reg):
            continue
        num = _extract_ka_number(reg)
        if min_num is not None and (num is None or num < int(min_num)):
            continue
        if max_num is not None and (num is None or num > int(max_num)):
            continue
        total += 1
        if seen.strip() == target_model:
            matched += 1
    if total == 0:
        return evidence == "code"
    return (matched / total) >= min_accuracy


class BusModelResolver:
    """Deterministic BusType + evidence-gated fleet_series -> 3D model_id mapper."""

    def __init__(
        self,
        config_path: Path | None = None,
        model_set: str = "original",
        fleet_series_path: Path | None = None,
        ground_truth_csv_path: Path | None = None,
    ) -> None:
        self.model_set = "private" if str(model_set).strip().lower() == "private" else "original"
        root_shared = config_path.parent if config_path is not None else Path(__file__).resolve().parents[1] / "shared"
        if fleet_series_path is None:
            fleet_series_path = root_shared / "fleet_series.json"
        if ground_truth_csv_path is None:
            ground_truth_csv_path = root_shared.parent / "docs" / "model-ground-truth.csv"

        if config_path is None or not config_path.exists():
            self.default_model = "ordinary-bs4" if self.model_set == "private" else "city-ordinary"
            self.by_bus_type: dict[str, str] = (
                {
                    "ordinary": "ordinary-bs4",
                    "old_non_lowfloor": "ordinary-bs4",
                    "low_floor": "sarige-bs6",
                    "feeder": "ordinary-bs4",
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
        else:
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

        csv_rows: list[tuple[str, str]] = []
        if ground_truth_csv_path.exists():
            import csv

            with open(ground_truth_csv_path, "r", encoding="utf-8") as f:
                reader = csv.DictReader(f)
                for r in reader:
                    reg = re.sub(r"[^A-Z0-9]", "", str(r.get("registration") or "").upper())
                    seen = str(r.get("model_seen") or "").strip()
                    if reg and seen:
                        csv_rows.append((reg, seen))

        self.fleet_rules: list[dict[str, Any]] = []
        if fleet_series_path.exists():
            with open(fleet_series_path, "r", encoding="utf-8") as f:
                fs_cfg = json.load(f)
            min_acc = float(fs_cfg.get("min_csv_accuracy", 0.9))
            for rule in fs_cfg.get("rules", []):
                if _evaluate_rule_against_csv(rule, csv_rows, min_acc):
                    compiled = dict(rule)
                    compiled["_re"] = re.compile(str(rule["pattern"]))
                    self.fleet_rules.append(compiled)

    def resolve_with_evidence(
        self,
        bus_type: BusType,
        info: dict[str, Any] | None = None,
        flags: str = "",
        vehicle_no: str = "",
    ) -> tuple[str, bool, str]:
        clean_veh = re.sub(r"[^A-Z0-9]", "", (vehicle_no or "").upper())
        ac = bool(
            (info or {}).get("ac") is True
            or "a" in re.sub(r"hb", "", flags or "")
            or bus_type in (BusType.VAJRA, BusType.VAYU_VAJRA, BusType.AC_VOLVO)
        )
        num = _extract_ka_number(clean_veh)

        if clean_veh:
            for rule in self.fleet_rules:
                if rule.get("ac") is not None and bool(rule["ac"]) != ac:
                    continue
                if not rule["_re"].match(clean_veh):
                    continue
                if rule.get("min_number") is not None and (num is None or num < int(rule["min_number"])):
                    continue
                if rule.get("max_number") is not None and (num is None or num > int(rule["max_number"])):
                    continue
                chosen = str(rule["model"] if self.model_set == "private" else rule.get("model_original", self.default_model))
                return chosen, True, str(rule.get("evidence") or "code")

        if bus_type == BusType.UNKNOWN:
            return self.by_bus_type.get("unknown", self.default_model), False, "service_default"

        return self.by_bus_type.get(bus_type.value, self.default_model), False, "service_default"

    def resolve(
        self,
        bus_type: BusType,
        info: dict[str, Any] | None = None,
        flags: str = "",
        vehicle_no: str = "",
    ) -> str:
        model_id, _, _ = self.resolve_with_evidence(bus_type, info, flags, vehicle_no)
        return model_id


_RAW_ID_RE = re.compile(
    r"^(?:"
    r"[A-Za-z][A-Za-z0-9_-]*:[0-9a-fA-F]{6,}(?:~\d+)?"
    r"|[0-9a-fA-F]{10,}"
    r"|BMTC-API:.*"
    r"|B\d{3,}"
    r"|[a-z]{2,}[A-Za-z0-9]{6,}:[A-Za-z0-9_-]+"
    r")$"
)
_B_INTERNAL_RE = re.compile(r"^B\d+$")
_VARIANT_RE = re.compile(r"^(.+?)~(\d+)$")


def looks_like_raw_id(val: str | None) -> bool:
    """Return True when a user-facing label looks like an unmapped raw feed/GTFS ID."""
    if not val:
        return False
    s = val.strip()
    if not s:
        return False
    if s.startswith("c:") or s.startswith("BMTC:"):
        return True
    return bool(_RAW_ID_RE.match(s))


def sanitize_stop_name(name: str | None) -> str:
    """Never show raw stop IDs or hex strings as stop names."""
    if not name or not str(name).strip():
        return "Unnamed stop"
    clean = str(name).strip()
    if looks_like_raw_id(clean) or (
        " " not in clean and "_" in clean and clean.split("_", 1)[0].isupper() and any(ch.isdigit() for ch in clean)
    ):
        return "Unnamed stop"
    return clean


_MARKETING_DESC_RE = re.compile(
    r"(?:mobile\s*ticketing|from\s+bmtc'?s\s+own\s+route\s+data\s*\([^)]*\)(?:,\s*added\s+by\s+reclaim\.city)?)",
    re.IGNORECASE,
)


def sanitize_route_desc(desc: str | None) -> str:
    """Remove promotional/provenance boilerplate (e.g. 'Mobile ticketing') while preserving service info."""
    if not desc:
        return ""
    cleaned = _MARKETING_DESC_RE.sub("", str(desc))
    parts = [p.strip(" ,;-") for p in re.split(r"[;|]", cleaned) if p.strip(" ,;-")]
    return " · ".join(parts)


class RouteKeyResolver:
    """Resolves reclaim.city routeKeys (BMTC:<hex>[~v], c:<text>, B<digits>) cleanly without DB leakage."""

    def __init__(self, static_lookup_path: Path | None = None) -> None:
        self._static_map: dict[str, tuple[str, str]] = {}
        self._static_by_short_upper: dict[str, tuple[str, str, str]] = {}
        if static_lookup_path and static_lookup_path.exists():
            try:
                if static_lookup_path.suffix == ".gz":
                    raw = gzip.decompress(static_lookup_path.read_bytes()).decode("utf-8")
                else:
                    raw = static_lookup_path.read_text(encoding="utf-8")
                data = json.loads(raw)
                if isinstance(data, dict):
                    for rid, pair in data.items():
                        if isinstance(pair, list) and len(pair) >= 2:
                            short = str(pair[0] or "").strip()
                            lng = str(pair[1] or "").strip()
                            self._static_map[str(rid)] = (short, lng)
                            if short and short.upper() not in self._static_by_short_upper:
                                self._static_by_short_upper[short.upper()] = (str(rid), short, lng)
            except Exception as exc:
                logger.warning("Failed loading static routes_lookup (%s): %s", static_lookup_path, exc)

    def resolve(
        self,
        *,
        working_id: str | None,
        route_hint: str | None,
        bus_type: BusType,
        flags: str = "",
        info: dict[str, Any] | None = None,
        db_store: Any | None = None,
    ) -> tuple[str, str | None, list[str], int | None]:
        """Return (display_route_no, route_long_name, route_candidates, variant_direction_hint)."""
        raw_work = working_id.strip() if isinstance(working_id, str) and working_id.strip() else None
        raw_hint = route_hint.strip() if isinstance(route_hint, str) and route_hint.strip() else None

        # Strip optional c: prefix on hints too
        if raw_hint and raw_hint.startswith("c:"):
            raw_hint = raw_hint[2:].strip() or None

        variant_dir: int | None = None
        base_work = raw_work
        if raw_work:
            m = _VARIANT_RE.match(raw_work)
            if m:
                base_work = m.group(1).strip()
                try:
                    variant_dir = int(m.group(2))
                except ValueError:
                    variant_dir = None

        # Form 2: c:<text> -> direct label (e.g. c:KIA-7A -> KIA-7A)
        if base_work and base_work.startswith("c:"):
            clean_label = base_work[2:].strip()
            if db_store is not None:
                resolved_no, cands = db_store.resolve_route_candidates(None, route_hint=clean_label)
                if cands:
                    meta = db_store.get_route_meta(cands[0])
                    lname = meta.get("route_long_name") if meta else None
                    return (resolved_no or clean_label), lname, cands, variant_dir
            hit = self._static_by_short_upper.get(clean_label.upper()) if clean_label else None
            if hit:
                return hit[1], hit[2] or None, [], variant_dir
            if clean_label and not looks_like_raw_id(clean_label):
                return clean_label, None, [], variant_dir
            return "Route not in timetable", None, [], variant_dir

        # Form 3: B<digits> (BMTC internal block/depot/callbus id absent from GTFS)
        if base_work and _B_INTERNAL_RE.match(base_work):
            if db_store is not None:
                resolved_no, cands = db_store.resolve_route_candidates(base_work, route_hint=raw_hint)
                if cands and resolved_no and not looks_like_raw_id(resolved_no):
                    meta = db_store.get_route_meta(cands[0])
                    lname = meta.get("route_long_name") if meta else None
                    return resolved_no, lname, cands, variant_dir
            if raw_hint and not looks_like_raw_id(raw_hint) and not _B_INTERNAL_RE.match(raw_hint):
                return raw_hint, None, [], variant_dir
            svc_txt = str((info or {}).get("service") or "").lower()
            if "call" in svc_txt:
                return "Callbus run", "Special / Callbus service", [], variant_dir
            if bus_type == BusType.FEEDER or "F" in (flags or ""):
                return "Feeder run", "Metro Feeder / Local shuttle", [], variant_dir
            if bus_type in (BusType.VAJRA, BusType.AC_VOLVO):
                return "AC service", "Special / Depot AC run", [], variant_dir
            if bus_type == BusType.VAYU_VAJRA:
                return "Airport service", "Special / Airport run", [], variant_dir
            return "Depot / Special run", "Not in public timetable", [], variant_dir

        # Form 1: BMTC:<hex> or GTFS route_id / short name
        if db_store is not None:
            resolved_no, cands = db_store.resolve_route_candidates(base_work or raw_work, route_hint=raw_hint)
            if cands and resolved_no and not looks_like_raw_id(resolved_no):
                meta = db_store.get_route_meta(cands[0])
                lname = meta.get("route_long_name") if meta else None
                return resolved_no, lname, cands, variant_dir

        if base_work and base_work in self._static_map:
            short, lng = self._static_map[base_work]
            if short and not looks_like_raw_id(short):
                return short, lng or None, [], variant_dir

        if raw_hint and not looks_like_raw_id(raw_hint) and not _B_INTERNAL_RE.match(raw_hint):
            st_hit = self._static_by_short_upper.get(raw_hint.upper())
            if st_hit:
                return st_hit[1], st_hit[2] or None, [], variant_dir
            return raw_hint, None, [], variant_dir

        if base_work and not looks_like_raw_id(base_work):
            return base_work, None, [], variant_dir

        return "Route not in timetable", None, [], variant_dir

