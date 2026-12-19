import type { Bus, BusType, EtaLabel } from "./bus";

export interface StopSearchItem {
  stop_id: string;
  stop_code: string;
  stop_name: string;
  stop_name_kn?: string | null;
  lat: number;
  lon: number;
  route_count?: number;
  area_hint?: string;
  live_arrivals_count?: number;
  soonest_eta_seconds?: number | null;
}

export interface RouteSearchItem {
  route_id: string;
  route_short_name: string;
  route_long_name: string;
  route_long_name_kn?: string | null;
  route_long_name_kn_derived?: boolean;
  route_desc: string;
  bus_type?: BusType;
  live_count?: number;
}

export interface VehicleSearchItem {
  vehicle_no: string;
  route_no: string | null;
  route_id: string | null;
  bus_type: BusType;
  destination?: string;
  fix_age_seconds?: number;
  in_service: boolean;
  lat: number;
  lon: number;
}

export interface SearchResponse {
  stops: StopSearchItem[];
  routes: RouteSearchItem[];
  vehicles?: VehicleSearchItem[];
}

export interface RouteShape {
  shape_id: string;
  direction_id: number;
  headsign: string;
  coordinates: [number, number][];
}

export interface RouteOrderedStop {
  stop_sequence: number;
  stop_id: string;
  stop_code: string;
  stop_name: string;
  stop_name_kn?: string | null;
  lat: number;
  lon: number;
}

export interface RouteDirectionInfo {
  direction_id: number;
  label: string;
  headsign: string;
  shape_id: string;
  trip_count: number;
  first_bus: string | null;
  last_bus: string | null;
  frequency_min: number | null;
  departures: string[];
  stops: RouteOrderedStop[];
}

export interface RouteDetailResponse {
  route_id: string;
  route_short_name: string;
  route_long_name: string;
  route_long_name_kn?: string | null;
  route_long_name_kn_derived?: boolean;
  route_desc: string;
  bbox: [number, number, number, number] | null;
  shapes: RouteShape[];
  directions?: RouteDirectionInfo[];
  stops: RouteOrderedStop[];
  variants?: RouteSearchItem[];
}

export interface LiveResponse {
  buses: Bus[];
  count: number;
  total_count: number;
  in_service_count?: number;
  filter_counts?: Record<string, number>;
  depots?: string[];
  stale: boolean;
  paused?: boolean;
  age_seconds: number | null;
  updated_at: string | null;
  credit: string;
  source?: string;
}

export interface VersionResponse {
  api_version: string;
  build_hash: string;
  db_build_hash: string | null;
  gtfs_date: string | null;
  db_available: boolean;
  serverless: boolean;
  env: string;
}

export interface BusAlsoOnRouteItem {
  vehicle_no: string;
  plate_formatted: string;
  destination: string;
  eta_minutes: number | null;
  eta_label: EtaLabel | null;
  direction_id: number | null;
}

export interface BusWorkingItem {
  route_id: string;
  route_short_name: string;
  direction_id: number;
  variant_name: string;
  stops_count: number;
  trips_per_day: number;
}

export interface BusDetailResponse {
  bus: Bus;
  also_on_route?: BusAlsoOnRouteItem[];
  also_on_route_count?: number;
  workings_on_service?: BusWorkingItem[];
  stale: boolean;
  paused?: boolean;
  age_seconds: number | null;
}

export interface StopArrivalItem {
  route_id: string | null;
  route_no: string;
  route_long_name: string;
  direction_id: number | null;
  headsign: string;
  trip_id: string | null;
  scheduled_time?: string;
  eta_seconds: number;
  eta_label: EtaLabel;
  stops_away?: number | null;
  distance_along_m?: number | null;
  vehicle_no: string | null;
  bus_type: string;
}

export interface StopArrivalsResponse {
  stop: StopSearchItem;
  routes: RouteSearchItem[];
  arrivals: StopArrivalItem[];
  stale: boolean;
  paused?: boolean;
  age_seconds: number | null;
}

export interface RouteLiveBusPosition {
  vehicle_no: string;
  direction_id: number | null;
  nearest_stop_id: string | null;
  nearest_stop_sequence: number | null;
  next_stop_id: string | null;
  next_stop_sequence: number | null;
  next_stop_eta_seconds: number | null;
  eta_label: EtaLabel | null;
  bus_type: BusType;
  stale_fix: boolean;
  fix_age_seconds: number;
  bunched?: boolean;
}

export interface RouteLiveResponse {
  route_id: string;
  buses: Bus[];
  count: number;
  stale: boolean;
  paused?: boolean;
  age_seconds: number | null;
  bunching_pairs?: Array<{
    direction_id: number | null;
    vehicles: [string, string];
    distance_m: number;
  }>;
  bus_positions?: RouteLiveBusPosition[];
  stop_etas: Record<
    string,
    {
      stop_id: string;
      vehicle_no: string;
      eta_seconds: number;
      eta_label: EtaLabel;
      stops_away?: number | null;
      distance_along_m?: number | null;
      direction_id: number | null;
    }
  >;
}

export interface NearbyStopItem extends StopSearchItem {
  distance_m: number;
  routes?: Array<{ route_id: string; route_short_name: string }>;
  next_buses?: StopArrivalItem[];
}

export interface NearbyResponse {
  stops: NearbyStopItem[];
  stale: boolean;
  paused?: boolean;
  age_seconds: number | null;
}

export interface FareResponse {
  unit_price: number;
  price: number;
  passengers: number;
  currency: string;
  service: string;
  source: string;
  approximate: boolean;
  distance_km: number;
  note: string | null;
  airport_note?: string | null;
  routes_covering?: Array<{
    route_id: string;
    route_short_name: string;
    route_long_name: string;
    service_category: string;
  }>;
}

export interface FareChartResponse {
  source: string;
  retrieved_date: string;
  categories: Array<{
    id: string;
    name_en: string;
    name_kn: string;
    min_inr: number;
    max_inr: number;
    notes_en: string;
    notes_kn: string;
  }>;
  rules_en: string[];
  rules_kn: string[];
}

export interface RouteListResponse {
  routes: Array<RouteSearchItem & { service_category: string }>;
  total: number;
  offset: number;
  limit: number;
}

export interface NextDepartureChip {
  offset_min: number;
  depart_time: string;
  eta_label: EtaLabel;
  eta_seconds?: number;
  vehicle_no?: string;
}

export interface BackupOptionItem {
  kind: "same_route_next" | "alt_route_same_stop" | "nearby_stop_alt";
  route_no: string;
  route_id?: string;
  stop_name: string;
  depart_time: string;
  eta_seconds?: number | null;
  eta_label: EtaLabel;
  extra_walk_m: number;
  summary: string;
}

export interface DirectRouteItem {
  route_id: string;
  route_no: string;
  route_long_name: string;
  bus_type: BusType;
  direction_id: number;
  board_stop: StopSearchItem;
  alight_stop: StopSearchItem;
  num_stops: number;
  walk_m: number;
  duration_min: number;
  next_departures: NextDepartureChip[];
  live_eta: {
    vehicle_no: string;
    eta_seconds: number;
    eta_label: EtaLabel;
  } | null;
}

export interface DirectRoutesResponse {
  routes: DirectRouteItem[];
  count: number;
  elapsed_ms: number;
}

export interface PlanLeg {
  route_id: string;
  route_no: string;
  route_long_name: string;
  direction_id: number;
  bus_type: BusType;
  board_stop: StopSearchItem;
  alight_stop: StopSearchItem;
  num_stops: number;
  depart_time: string;
  arrive_time: string;
  duration_min: number;
  eta_label?: EtaLabel;
  reliability_hint?: string;
  fare: FareResponse;
  live_eta: {
    vehicle_no: string;
    eta_seconds: number;
    eta_label: EtaLabel;
  } | null;
  next_departures?: NextDepartureChip[];
  coordinates: [number, number][];
}

export interface PlanOption {
  transfers: number;
  depart_time: string;
  arrive_time: string;
  duration_min: number;
  walk_m: number;
  origin_walk_m: number;
  transfer_walk_m: number;
  dest_walk_m: number;
  eta_label?: EtaLabel;
  delay_seconds?: number;
  fare: {
    price: number;
    currency: string;
    approximate: boolean;
  };
  legs: PlanLeg[];
  backups?: BackupOptionItem[];
}

export interface PlanResponse {
  from: { lat: number; lon: number; stop_id: string | null };
  to: { lat: number; lon: number; stop_id: string | null };
  depart_query_time: string;
  arrive_by: boolean;
  sort_by?: string;
  options: PlanOption[];
  timed_out: boolean;
  elapsed_ms: number;
  note: string | null;
}

export interface TimetableResponse {
  route: RouteSearchItem;
  direction_id: number;
  date: string;
  day_type: string;
  stop: StopSearchItem | null;
  stops: RouteOrderedStop[];
  departures: Array<{
    trip_id: string;
    headsign: string;
    dep_sec: number;
    time: string;
    next_day: boolean;
  }>;
}

export interface HelplinesResponse {
  disclaimer_key?: string;
  contacts: Array<{
    id: string;
    label_en: string;
    label_kn: string;
    number: string;
    tel: string;
    verified: boolean;
    source: string;
  }>;
  feedback_links?: {
    portal: string;
    grievance_portal: string;
    complaints_email: string;
  };
}

export interface MetaConfigResponse {
  enable_3d_buses: boolean;
  max_3d_buses: number;
  poll_interval_seconds: number;
  model_manifest_url: string;
  draco_decoder_path: string;
}

export interface StatsResponse {
  generated_at: string;
  database: {
    stops: number;
    routes: number;
    unique_route_numbers: number;
    trips: number;
    shapes: number;
    stop_times: number;
    fare_attributes: number;
    fare_rules: number;
    kannada_stops_count: number;
    kannada_stops_pct: number;
    kannada_routes_count: number;
    kannada_routes_pct: number;
    kannada_routes_derived_count?: number;
    kannada_routes_derived_pct?: number;
  };
  eta_accuracy?: {
    status: string;
    total_observations: number;
    by_label: Record<
      string,
      {
        count: number;
        avg_error_s: number | null;
        avg_abs_error_s: number | null;
        median_abs_error_s: number | null;
      }
    >;
  };
  history?: {
    size_mb: number;
    position_rows: number;
    poll_rows: number;
    retention_days: number;
    max_mb: number;
    rows_per_day_est: number;
    mb_per_day_est: number;
    projected_retention_mb: number;
  };
  fare_validation: {
    source: string;
    verified_samples_matched: number;
    verified_samples_total: number;
    note: string;
  };
  live: {
    live_source?: string;
    source_switches?: number;
    live_age_seconds: number | null;
    live_count: number;
    in_service_count: number;
    out_of_service_count: number;
    live_stale: boolean;
    matched_route_pct: number;
    matched_info_pct: number;
    matched_trip_pct: number;
    by_type: Record<string, number>;
    by_model?: Record<string, number>;
    unknown_model_share_pct?: number;
  };
  unverified_items: string[];
  out_of_scope_items: string[];
}

export interface StopsGeoJSON {
  type: "FeatureCollection";
  features: Array<{
    type: "Feature";
    geometry: {
      type: "Point";
      coordinates: [number, number];
    };
    properties: {
      id: string;
      name: string;
      name_kn?: string;
    };
  }>;
}
