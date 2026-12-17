import busTypesConfig from "../../../shared/bus_types.json";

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
  tags: string[];
  service_status?: ServiceStatus;
  in_service?: boolean;
  next_stop_id?: string | null;
  next_stop_name?: string | null;
  next_stop_eta_seconds?: number | null;
  eta_label?: EtaLabel | null;
  eta_status?: string;
  upcoming_stops?: UpcomingStopEta[];
  depot?: string | null;
  operator?: string | null;
  source?: string;
  destination?: string;
  destination_kn?: string | null;
  model_id?: string;
  last_update?: string;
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
