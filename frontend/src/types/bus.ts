import busTypesConfig from "../../../shared/bus_types.json" with { type: "json" };

export type BusType =
  | "ordinary"
  | "old_non_lowfloor"
  | "low_floor"
  | "ac_volvo"
  | "electric"
  | "vayu_vajra"
  | "vajra"
  | "feeder"
  | "unknown";

export type EtaLabel = "LIVE" | "ESTIMATED" | "SCHEDULED";
export type ServiceStatus = "in_service" | "waiting" | "out_of_service";

export interface UpcomingStopEta {
  stop_id: string;
  stop_name: string;
  stop_name_kn?: string | null;
  stop_sequence?: number | null;
  eta_seconds: number;
  eta_label: EtaLabel;
  stops_away?: number | null;
  distance_along_m?: number | null;
}

export interface Bus {
  vehicle_no: string;
  plate_formatted?: string;
  route_no: string | null;
  route_id?: string | null;
  route_long_name?: string | null;
  trip_id?: string | null;
  direction_id?: number | null;
  lat: number;
  lon: number;
  heading: number | null;
  speed: number | null;
  updated_at: string;
  fix_timestamp?: number;
  fix_age_seconds?: number;
  stale_fix?: boolean;
  bus_type: BusType;
  type_key?: string;
  service_family?: string;
  ac?: boolean;
  powertrain?: string;
  low_floor?: string;
  raw_flags?: string;
  tags: string[];
  service_status?: ServiceStatus;
  in_service?: boolean;
  next_stop_id?: string | null;
  next_stop_name?: string | null;
  next_stop_eta_seconds?: number | null;
  nearest_stop_id?: string | null;
  nearest_stop_sequence?: number | null;
  eta_label?: EtaLabel | null;
  eta_status?: string;
  upcoming_stops?: UpcomingStopEta[];
  depot?: string | null;
  operator?: string | null;
  source?: string;
  destination?: string;
  destination_kn?: string | null;
  model_id?: string;
  model_verified?: boolean;
  model_evidence?: string;
  last_update?: string;
}

export interface BusClassification {
  service_family: string;
  ac: boolean;
  status: ServiceStatus;
  powertrain: "electric" | "not marked";
  low_floor: "low_floor" | "non_low_floor" | "not marked";
  bus_type: BusType;
  type_key: string;
  raw_flags: string;
  plate_formatted: string;
  tags: string[];
}

const KA_PLATE_RE = /^KA(\d{2})([A-Z]{1,3})(\d{4})$/;

export function formatRegistrationPlate(reg: string): string {
  const clean = (reg || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const m = KA_PLATE_RE.exec(clean);
  if (m) return `KA ${m[1]} ${m[2]} ${m[3]}`;
  return clean;
}

export function classifyBusRecord(
  registration: string,
  flags = "",
  info: Record<string, unknown> | null = null,
): BusClassification {
  const inf = info ?? {};
  const rawFlags = String(flags || "").trim();
  const effectiveFlags = rawFlags.replace(/hb/g, "");
  const cfg = busTypesConfig as {
    service_map?: Record<string, { bus_type: string; tags?: string[] }>;
    flag_service_map?: Record<string, { bus_type: string; tags?: string[] }>;
    flag_tag_map?: Record<string, string>;
    known_status_flags?: string[];
    out_of_service_flags?: string[];
    out_of_service_statuses?: string[];
    bus_types: Record<string, { default_tags?: string[] }>;
  };

  const tags = new Set<string>();
  for (const attr of ["ac", "electric", "low_floor"]) {
    if (inf[attr] === true) tags.add(attr);
  }

  let matchedService: { bus_type: string; tags?: string[] } | null = null;
  let unrecognizedService = false;
  let unrecognizedFlag = false;

  const rawService = typeof inf.service === "string" ? inf.service.trim().toLowerCase() : "";
  if (rawService) {
    const svcHit = cfg.service_map?.[rawService];
    if (svcHit) {
      matchedService = svcHit;
      for (const tg of svcHit.tags ?? []) tags.add(tg);
    } else {
      unrecognizedService = true;
    }
  }

  const knownStatus = new Set(cfg.known_status_flags ?? []);
  for (const ch of effectiveFlags) {
    const tagVal = cfg.flag_tag_map?.[ch];
    if (tagVal) {
      tags.add(tagVal);
      continue;
    }
    const flagSvc = cfg.flag_service_map?.[ch];
    if (flagSvc) {
      if (!matchedService) matchedService = flagSvc;
      for (const tg of flagSvc.tags ?? []) tags.add(tg);
      continue;
    }
    if (!knownStatus.has(ch)) {
      unrecognizedFlag = true;
    }
  }

  const familyByFlag: Record<string, string> = {
    K: "vayu_vajra",
    V: "vajra",
    X: "express",
    F: "feeder",
    B: "big_circle",
    C: "chakra",
    S: "callbus",
    D: "depot",
    Z: "special",
    R: "v_ksrtc",
  };
  let serviceFamily = "regular";
  for (const ch of effectiveFlags) {
    if (familyByFlag[ch]) {
      serviceFamily = familyByFlag[ch];
      break;
    }
  }
  if (serviceFamily === "regular" && rawService) {
    if (rawService.includes("vayu vajra")) serviceFamily = "vayu_vajra";
    else if (rawService.includes("vajra")) serviceFamily = "vajra";
    else if (rawService.includes("express")) serviceFamily = "express";
    else if (rawService.includes("feeder")) serviceFamily = "feeder";
    else if (rawService.includes("big circle")) serviceFamily = "big_circle";
    else if (rawService.includes("chakra")) serviceFamily = "chakra";
    else if (rawService.includes("callbus") || rawService.includes("shuttle")) serviceFamily = "callbus";
    else if (rawService.includes("depot")) serviceFamily = "depot";
    else if (rawService.includes("special") || rawService.includes("darshana")) serviceFamily = "special";
    else if (rawService.includes("ksrtc")) serviceFamily = "v_ksrtc";
  }

  let busType: BusType = "ordinary";
  if (unrecognizedService) {
    busType = "unknown";
  } else if (
    matchedService &&
    ["vayu_vajra", "vajra", "feeder"].includes(matchedService.bus_type)
  ) {
    busType = matchedService.bus_type as BusType;
  } else if (tags.has("electric")) {
    busType = "electric";
  } else if (tags.has("ac")) {
    busType = "ac_volvo";
  } else if (tags.has("low_floor")) {
    busType = "low_floor";
  } else if (
    inf.low_floor === false &&
    !unrecognizedFlag &&
    (!matchedService || matchedService.bus_type === "ordinary")
  ) {
    busType = "old_non_lowfloor";
  } else if (matchedService) {
    busType = matchedService.bus_type as BusType;
  } else if (unrecognizedFlag) {
    busType = "unknown";
  }

  for (const dt of cfg.bus_types[busType]?.default_tags ?? []) {
    tags.add(dt);
  }

  const outFlags = new Set(cfg.out_of_service_flags ?? ["n", "p", "D"]);
  const outStatuses = new Set(cfg.out_of_service_statuses ?? ["in_depot", "no_trip"]);
  const rawStat = typeof inf.status === "string" ? inf.status : "";
  let status: ServiceStatus = "in_service";
  if (
    (rawStat && outStatuses.has(rawStat)) ||
    Array.from(effectiveFlags).some((c) => outFlags.has(c)) ||
    (!matchedService && inf.trip === "none" && !rawFlags)
  ) {
    status = "out_of_service";
  } else if (rawStat === "waiting_for_next_trip" || effectiveFlags.includes("u")) {
    status = "waiting";
  }

  const ac =
    tags.has("ac") ||
    busType === "vajra" ||
    busType === "vayu_vajra" ||
    busType === "ac_volvo";
  const powertrain: "electric" | "not marked" =
    tags.has("electric") || effectiveFlags.includes("e") || inf.electric === true
      ? "electric"
      : "not marked";
  const lowFloor: "low_floor" | "non_low_floor" | "not marked" =
    tags.has("low_floor") || effectiveFlags.includes("l") || inf.low_floor === true
      ? "low_floor"
      : inf.low_floor === false
        ? "non_low_floor"
        : "not marked";
  const typeKey =
    busType === "ordinary" && serviceFamily === "express" && !ac
      ? "express"
      : busType;

  return {
    service_family: serviceFamily,
    ac,
    status,
    powertrain,
    low_floor: lowFloor,
    bus_type: busType,
    type_key: typeKey,
    raw_flags: rawFlags,
    plate_formatted: formatRegistrationPlate(registration),
    tags: Array.from(tags).sort(),
  };
}

export interface BusTypeMeta {
  label: string;
  label_kn?: string;
  color: string;
  fare_category?: string;
  default_tags: string[];
}

export const BUS_TYPE_META: Record<BusType, BusTypeMeta> =
  busTypesConfig.bus_types as Record<BusType, BusTypeMeta>;

export function getBusTypeColorExpression(): unknown[] {
  const expr: unknown[] = ["match", ["get", "bus_type"]];
  for (const [busType, meta] of Object.entries(BUS_TYPE_META)) {
    expr.push(busType, meta.color);
  }
  expr.push(BUS_TYPE_META.unknown.color);
  return expr;
}
