export interface SavedStop {
  stop_id: string;
  stop_name: string;
  stop_name_kn?: string | null;
  lat: number;
  lon: number;
}

export interface SavedRoute {
  route_id: string;
  route_short_name: string;
  route_long_name?: string;
}

export interface RecentTripQuery {
  fromLabel: string;
  fromRef: string;
  toLabel: string;
  toRef: string;
}

export interface MapFilterState {
  types: string[];
  inServiceOnly: boolean;
  routeQuery: string;
  depot: string;
}

export interface WatchedBusState {
  vehicle_no: string;
  route_no: string | null;
  route_id: string | null;
  alert_stops_threshold: number;
}

export interface RecentBusItem {
  vehicle_no: string;
  route_no: string | null;
  route_id: string | null;
  bus_type: string;
  lat: number;
  lon: number;
}

const FAV_STOPS_KEY = "bmtc_fav_stops_v1";
const FAV_ROUTES_KEY = "bmtc_fav_routes_v1";
const RECENT_TRIPS_KEY = "bmtc_recent_trips_v1";
const HOME_STOP_KEY = "bmtc_home_stop_v1";
const WORK_STOP_KEY = "bmtc_work_stop_v1";
const MAP_FILTERS_KEY = "bmtc_map_filters_v1";
const WATCHED_BUS_KEY = "bmtc_watched_bus_v1";
const WATCHED_STOPS_KEY = "bmtc_watched_stops_v1";
const RECENT_BUSES_KEY = "bmtc_recent_buses_v1";
const REDUCE_MOTION_KEY = "bmtc_reduce_motion_v1";
const ENABLE_3D_KEY = "bmtc_enable_3d_buses_v1";
const THEME_KEY = "bmtc_theme_v1";
const DARK_WEIGHT_KEY = "bmtc_dark_weight_v1";
const CLASSIC_MODE_KEY = "bmtc_classic_mode_v1";
const ONBOARDING_KEY = "bmtc_onboarding_done_v1";

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, val: unknown): void {
  try {
    if (val === null) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(val));
    }
  } catch {
    // Ignore storage quota errors
  }
}

export function getHomePlace(): SavedStop | null {
  return readJson<SavedStop | null>(HOME_STOP_KEY, null);
}

export function setHomePlace(stop: SavedStop | null): void {
  writeJson(HOME_STOP_KEY, stop);
}

export function getWorkPlace(): SavedStop | null {
  return readJson<SavedStop | null>(WORK_STOP_KEY, null);
}

export function setWorkPlace(stop: SavedStop | null): void {
  writeJson(WORK_STOP_KEY, stop);
}

export function getFavoriteStops(): SavedStop[] {
  return readJson<SavedStop[]>(FAV_STOPS_KEY, []);
}

export function isFavoriteStop(stopId: string): boolean {
  return getFavoriteStops().some((s) => s.stop_id === stopId);
}

export function toggleFavoriteStop(stop: SavedStop): boolean {
  const list = getFavoriteStops();
  const idx = list.findIndex((s) => s.stop_id === stop.stop_id);
  if (idx >= 0) {
    list.splice(idx, 1);
    writeJson(FAV_STOPS_KEY, list);
    return false;
  }
  list.unshift(stop);
  writeJson(FAV_STOPS_KEY, list.slice(0, 12));
  return true;
}

export function getFavoriteRoutes(): SavedRoute[] {
  return readJson<SavedRoute[]>(FAV_ROUTES_KEY, []);
}

export function isFavoriteRoute(routeId: string): boolean {
  return getFavoriteRoutes().some((r) => r.route_id === routeId);
}

export function toggleFavoriteRoute(route: SavedRoute): boolean {
  const list = getFavoriteRoutes();
  const idx = list.findIndex((r) => r.route_id === route.route_id);
  if (idx >= 0) {
    list.splice(idx, 1);
    writeJson(FAV_ROUTES_KEY, list);
    return false;
  }
  list.unshift(route);
  writeJson(FAV_ROUTES_KEY, list.slice(0, 12));
  return true;
}

export function getRecentTrips(): RecentTripQuery[] {
  return readJson<RecentTripQuery[]>(RECENT_TRIPS_KEY, []);
}

export function pushRecentTrip(trip: RecentTripQuery): void {
  const list = getRecentTrips().filter(
    (item) => !(item.fromRef === trip.fromRef && item.toRef === trip.toRef)
  );
  list.unshift(trip);
  writeJson(RECENT_TRIPS_KEY, list.slice(0, 6));
}

export const DEFAULT_MAP_FILTERS: MapFilterState = {
  types: [],
  inServiceOnly: true,
  routeQuery: "",
  depot: "",
};

export function getMapFilters(): MapFilterState {
  const saved = readJson<Partial<MapFilterState>>(MAP_FILTERS_KEY, DEFAULT_MAP_FILTERS);
  return {
    types: Array.isArray(saved.types) ? saved.types : [],
    inServiceOnly: saved.inServiceOnly !== false,
    routeQuery: typeof saved.routeQuery === "string" ? saved.routeQuery : "",
    depot: typeof saved.depot === "string" ? saved.depot : "",
  };
}

export function saveMapFilters(filters: MapFilterState): void {
  writeJson(MAP_FILTERS_KEY, filters);
}

export function getWatchedBus(): WatchedBusState | null {
  return readJson<WatchedBusState | null>(WATCHED_BUS_KEY, null);
}

export function setWatchedBus(state: WatchedBusState | null): void {
  writeJson(WATCHED_BUS_KEY, state);
}

export function getWatchedStops(): SavedStop[] {
  return readJson<SavedStop[]>(WATCHED_STOPS_KEY, []);
}

export function isWatchedStop(stopId: string): boolean {
  return getWatchedStops().some((s) => s.stop_id === stopId);
}

export function toggleWatchedStop(stop: SavedStop): boolean {
  const list = getWatchedStops();
  const idx = list.findIndex((s) => s.stop_id === stop.stop_id);
  if (idx >= 0) {
    list.splice(idx, 1);
    writeJson(WATCHED_STOPS_KEY, list);
    return false;
  }
  list.unshift(stop);
  writeJson(WATCHED_STOPS_KEY, list.slice(0, 10));
  // Sync with favorite stops so Watch also adds to favorites
  if (!isFavoriteStop(stop.stop_id)) {
    toggleFavoriteStop(stop);
  }
  return true;
}

export function getRecentBuses(): RecentBusItem[] {
  return readJson<RecentBusItem[]>(RECENT_BUSES_KEY, []);
}

export function pushRecentBus(bus: RecentBusItem): void {
  const list = getRecentBuses().filter((b) => b.vehicle_no !== bus.vehicle_no);
  list.unshift(bus);
  writeJson(RECENT_BUSES_KEY, list.slice(0, 6));
}

export function getReduceMotion(): boolean {
  try {
    const saved = localStorage.getItem(REDUCE_MOTION_KEY);
    if (saved === "1" || saved === "true") return true;
    if (saved === "0" || saved === "false") return false;
  } catch {
    // Ignore storage error
  }
  return (
    typeof window !== "undefined" &&
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches)
  );
}

export function setReduceMotion(val: boolean): void {
  try {
    localStorage.setItem(REDUCE_MOTION_KEY, val ? "1" : "0");
  } catch {
    // Ignore storage error
  }
}

export function getEnable3dBuses(): boolean {
  try {
    const saved = localStorage.getItem(ENABLE_3D_KEY);
    if (saved === "0" || saved === "false") return false;
    if (saved === "1" || saved === "true") return true;
  } catch {
    // Ignore storage error
  }
  if (typeof window === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    return Boolean(window.WebGL2RenderingContext && canvas.getContext("webgl2"));
  } catch {
    return false;
  }
}

export function setEnable3dBuses(val: boolean): void {
  try {
    localStorage.setItem(ENABLE_3D_KEY, val ? "1" : "0");
  } catch {
    // Ignore storage error
  }
}

export function getTheme(): "light" | "dark" {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "dark" || saved === "light") return saved;
  } catch {
    // Ignore
  }
  return typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: dark)")?.matches
    ? "dark"
    : "light";
}

export function setTheme(theme: "light" | "dark"): void {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Ignore
  }
}

export function getDarkTextWeight(): "light" | "regular" {
  try {
    const saved = localStorage.getItem(DARK_WEIGHT_KEY);
    if (saved === "regular" || saved === "light") return saved;
  } catch {
    // Ignore
  }
  return "light";
}

export function setDarkTextWeight(weight: "light" | "regular"): void {
  try {
    localStorage.setItem(DARK_WEIGHT_KEY, weight);
  } catch {
    // Ignore
  }
}

export function getClassicMode(): boolean {
  try {
    return localStorage.getItem(CLASSIC_MODE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setClassicMode(enabled: boolean): void {
  try {
    localStorage.setItem(CLASSIC_MODE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore
  }
}

export function isOnboardingDismissed(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_KEY) === "1";
  } catch {
    return false;
  }
}

export function dismissOnboarding(): void {
  try {
    localStorage.setItem(ONBOARDING_KEY, "1");
  } catch {
    // Ignore
  }
}
