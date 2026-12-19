import { APP_CONFIG } from "../config";
import { t } from "../i18n";
import {
  LiveReliabilityChain,
  type LiveFetchResult,
} from "./liveFallback";
import type {
  BusDetailResponse,
  DirectRoutesResponse,
  FareChartResponse,
  FareResponse,
  HelplinesResponse,
  LiveResponse,
  MetaConfigResponse,
  NearbyResponse,
  PlanResponse,
  RouteDetailResponse,
  RouteListResponse,
  RouteLiveResponse,
  SearchResponse,
  StatsResponse,
  StopArrivalsResponse,
  StopsGeoJSON,
  TimetableResponse,
  VersionResponse,
} from "../types/api";

const liveChain = new LiveReliabilityChain();

export class ApiError extends Error {
  status: number;
  retryAfterSec?: number;
  constructor(message: string, status = 0, retryAfterSec?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

function apiUrl(path: string): string {
  return `${APP_CONFIG.apiBaseUrl}${path}`;
}

export function reportClientError(
  message: string,
  component = "app",
  line?: number
): void {
  if (!navigator.onLine) return;
  try {
    void fetch(apiUrl("/api/client-error"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: message.slice(0, 300),
        component: component.slice(0, 80),
        line,
      }),
      keepalive: true,
    });
  } catch {
    // Non-fatal
  }
}

async function fetchJson<T>(
  path: string,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<T> {
  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? 10000;
  const externalSignal = options?.signal;
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const resp = await fetch(apiUrl(path), {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!resp.ok) {
      if (resp.status === 429) {
        const ra = Number(resp.headers.get("Retry-After") || "5");
        const sec = Number.isFinite(ra) && ra > 0 ? Math.ceil(ra) : 5;
        throw new ApiError(t("err_rate_limit", { s: sec }), 429, sec);
      }
      if (resp.status === 503) {
        throw new ApiError(t("err_unavailable"), 503);
      }
      let detail = `Request failed (${resp.status})`;
      try {
        const body = (await resp.json()) as { detail?: string };
        if (body.detail) detail = body.detail;
      } catch {
        // Ignore parse error
      }
      throw new ApiError(detail, resp.status);
    }
    return (await resp.json()) as T;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof DOMException && err.name === "AbortError") {
      if (timedOut && !externalSignal?.aborted) {
        throw new ApiError(t("err_timeout"), 408);
      }
      throw err;
    }
    if (!navigator.onLine) {
      throw new ApiError(t("offline_badge"), 0);
    }
    throw new ApiError("Network unavailable. Check connection.", 0);
  } finally {
    window.clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function fetchStopsGeoJSON(signal?: AbortSignal): Promise<StopsGeoJSON> {
  try {
    return await fetchJson<StopsGeoJSON>("/data/stops.geojson", {
      signal,
      timeoutMs: 15000,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    return fetchJson<StopsGeoJSON>("/api/stops", { signal, timeoutMs: 15000 });
  }
}

export function searchStopsAndRoutes(
  query: string,
  signal?: AbortSignal,
  coords?: { lat: number; lon: number } | null
): Promise<SearchResponse> {
  const qs = new URLSearchParams({ q: query });
  if (coords) {
    qs.set("lat", coords.lat.toFixed(5));
    qs.set("lon", coords.lon.toFixed(5));
  }
  return fetchJson<SearchResponse>(`/api/search?${qs.toString()}`, {
    signal,
    timeoutMs: 8000,
  });
}

export function fetchRouteDetail(
  routeId: string,
  dateStr?: string,
  signal?: AbortSignal
): Promise<RouteDetailResponse> {
  const qs = new URLSearchParams();
  if (dateStr) qs.set("date", dateStr);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return fetchJson<RouteDetailResponse>(
    `/api/route/${encodeURIComponent(routeId)}${suffix}`,
    { signal, timeoutMs: 10000 }
  );
}

export function fetchRouteLive(
  routeId: string,
  signal?: AbortSignal
): Promise<RouteLiveResponse> {
  return fetchJson<RouteLiveResponse>(
    `/api/route/${encodeURIComponent(routeId)}/live`,
    { signal, timeoutMs: 10000 }
  );
}

export function fetchBusDetail(
  vehicleNo: string,
  signal?: AbortSignal
): Promise<BusDetailResponse> {
  return fetchJson<BusDetailResponse>(
    `/api/bus/${encodeURIComponent(vehicleNo)}`,
    { signal, timeoutMs: 8000 }
  );
}

export function fetchStopArrivals(
  stopId: string,
  signal?: AbortSignal
): Promise<StopArrivalsResponse> {
  return fetchJson<StopArrivalsResponse>(
    `/api/stop/${encodeURIComponent(stopId)}/arrivals`,
    { signal, timeoutMs: 10000 }
  );
}

export function fetchNearbyStops(
  lat: number,
  lon: number,
  signal?: AbortSignal
): Promise<NearbyResponse> {
  const qs = new URLSearchParams({
    lat: lat.toFixed(5),
    lon: lon.toFixed(5),
    radius_m: "900",
    limit: "10",
  });
  return fetchJson<NearbyResponse>(`/api/nearby?${qs.toString()}`, {
    signal,
    timeoutMs: 10000,
  });
}

export interface PlanQueryOptions {
  sort?: "fastest" | "fewest_transfers" | "least_walk";
  acOnly?: boolean;
  nonAcOnly?: boolean;
  avoidTypes?: string[];
  maxWalkM?: number;
  maxTransfers?: number;
}

export function fetchPlan(
  fromRef: string,
  toRef: string,
  when?: string,
  arriveBy?: boolean,
  signal?: AbortSignal,
  opts?: PlanQueryOptions
): Promise<PlanResponse> {
  const qs = new URLSearchParams({ from: fromRef, to: toRef });
  if (when) qs.set("when", when);
  if (arriveBy) qs.set("arrive_by", "true");
  if (opts?.sort) qs.set("sort", opts.sort);
  if (opts?.acOnly) qs.set("ac_only", "true");
  if (opts?.nonAcOnly) qs.set("non_ac_only", "true");
  if (opts?.avoidTypes && opts.avoidTypes.length > 0) {
    qs.set("avoid_types", opts.avoidTypes.join(","));
  }
  if (opts?.maxWalkM) qs.set("max_walk_m", String(opts.maxWalkM));
  if (opts?.maxTransfers !== undefined) {
    qs.set("max_transfers", String(opts.maxTransfers));
  }
  return fetchJson<PlanResponse>(`/api/plan?${qs.toString()}`, {
    signal,
    timeoutMs: 12000,
  });
}

export function fetchDirectRoutes(
  fromRef: string,
  toRef: string,
  when?: string,
  signal?: AbortSignal
): Promise<DirectRoutesResponse> {
  const qs = new URLSearchParams({ from: fromRef, to: toRef });
  if (when) qs.set("when", when);
  return fetchJson<DirectRoutesResponse>(`/api/direct?${qs.toString()}`, {
    signal,
    timeoutMs: 8000,
  });
}

export function fetchFare(
  fromStop: string,
  toStop: string,
  service: string,
  routeId?: string,
  passengers = 1,
  signal?: AbortSignal
): Promise<FareResponse> {
  const qs = new URLSearchParams({
    from_stop: fromStop,
    to_stop: toStop,
    service,
    passengers: String(passengers),
  });
  if (routeId) qs.set("route_id", routeId);
  return fetchJson<FareResponse>(`/api/fare?${qs.toString()}`, {
    signal,
    timeoutMs: 8000,
  });
}

export function fetchFareChart(signal?: AbortSignal): Promise<FareChartResponse> {
  return fetchJson<FareChartResponse>("/api/fare/chart", {
    signal,
    timeoutMs: 8000,
  });
}

export function fetchRoutesList(
  q = "",
  offset = 0,
  limit = 40,
  signal?: AbortSignal,
  opts?: { busType?: string; ac?: string; sort?: string }
): Promise<RouteListResponse> {
  const qs = new URLSearchParams({
    q,
    offset: String(offset),
    limit: String(limit),
  });
  if (opts?.busType) qs.set("bus_type", opts.busType);
  if (opts?.ac) qs.set("ac", opts.ac);
  if (opts?.sort) qs.set("sort", opts.sort);
  return fetchJson<RouteListResponse>(`/api/routes?${qs.toString()}`, {
    signal,
    timeoutMs: 10000,
  });
}

export function fetchTimetable(
  routeId: string,
  direction: number,
  stopId?: string,
  dateStr?: string,
  signal?: AbortSignal
): Promise<TimetableResponse> {
  const qs = new URLSearchParams({
    route: routeId,
    direction: String(direction),
  });
  if (stopId) qs.set("stop", stopId);
  if (dateStr) qs.set("date", dateStr);
  return fetchJson<TimetableResponse>(`/api/timetable?${qs.toString()}`, {
    signal,
    timeoutMs: 10000,
  });
}

export function fetchStats(signal?: AbortSignal): Promise<StatsResponse> {
  return fetchJson<StatsResponse>("/api/stats", { signal, timeoutMs: 10000 });
}

export function fetchHelplines(
  signal?: AbortSignal
): Promise<HelplinesResponse> {
  return fetchJson<HelplinesResponse>("/api/meta/helplines", {
    signal,
    timeoutMs: 8000,
  });
}

export function fetchMetaConfig(
  signal?: AbortSignal
): Promise<MetaConfigResponse> {
  return fetchJson<MetaConfigResponse>("/api/meta/config", {
    signal,
    timeoutMs: 6000,
  });
}

export function fetchVersionInfo(
  signal?: AbortSignal
): Promise<VersionResponse> {
  return fetchJson<VersionResponse>("/api/version", {
    signal,
    timeoutMs: 6000,
  });
}

export interface HealthStatusResponse {
  db: string;
  build_hash?: string;
  env?: string;
  serverless?: boolean;
  live_count?: number;
  live_age_seconds?: number | null;
  live_stale?: boolean;
  live_source?: string;
  poller_last_error?: string | null;
}

export function fetchHealthStatus(
  signal?: AbortSignal
): Promise<HealthStatusResponse> {
  return fetchJson<HealthStatusResponse>("/api/health", {
    signal,
    timeoutMs: 6000,
  });
}

export function getLiveChainTier(): string {
  return liveChain.getActiveTier();
}

export interface LiveFilterParams {
  types?: string[];
  route?: string;
  depot?: string;
  includeOutOfService?: boolean;
  selectedVehicle?: string | null;
}

function buildLiveQueryParams(
  bbox: [number, number, number, number],
  filters?: LiveFilterParams
): URLSearchParams {
  const qs = new URLSearchParams({
    bbox: bbox.map((v) => v.toFixed(5)).join(","),
  });
  if (filters?.types && filters.types.length > 0) {
    qs.set("types", filters.types.join(","));
  }
  if (filters?.route && filters.route.trim()) {
    qs.set("route", filters.route.trim());
  }
  if (filters?.depot && filters.depot.trim()) {
    qs.set("depot", filters.depot.trim());
  }
  if (filters?.includeOutOfService) {
    qs.set("include_out_of_service", "true");
  }
  if (filters?.selectedVehicle) {
    qs.set("selected_vehicle", filters.selectedVehicle);
  }
  return qs;
}

export function fetchLiveBusesWithFallback(
  bbox: [number, number, number, number],
  signal?: AbortSignal,
  filters?: LiveFilterParams
): Promise<LiveFetchResult> {
  const qs = buildLiveQueryParams(bbox, filters);
  return liveChain.fetchLiveWithFallback(bbox, qs, APP_CONFIG.apiBaseUrl, signal);
}

export async function fetchLiveBuses(
  bbox: [number, number, number, number],
  signal?: AbortSignal,
  filters?: LiveFilterParams
): Promise<LiveResponse> {
  const result = await fetchLiveBusesWithFallback(bbox, signal, filters);
  return result.response;
}
