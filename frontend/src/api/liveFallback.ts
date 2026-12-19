import type { LiveResponse } from "../types/api.ts";
import type { Bus, BusType } from "../types/bus.ts";

export type LiveSourceTier =
  | "backend_api"
  | "vercel_proxy"
  | "browser_direct"
  | "indexeddb_cache";

export interface LiveFetchResult {
  response: LiveResponse;
  activeTier: LiveSourceTier;
  backendDown: boolean;
  sourceLabel: string;
}

export interface SnapshotStore {
  getLatest(): Promise<{ savedAtMs: number; response: LiveResponse } | null>;
  saveLatest(savedAtMs: number, response: LiveResponse): Promise<void>;
}

const RAW_ID_RE =
  /^(?:[A-Za-z][A-Za-z0-9_-]*:[0-9a-fA-F]{6,}(?:~\d+)?|[0-9a-fA-F]{10,}|BMTC-API:.*|B\d{3,}|[a-z]{2,}[A-Za-z0-9]{6,}:[A-Za-z0-9_-]+)$/;
const BASE62_ID_RE = /^[A-Za-z0-9]{8}$/;
const B_INTERNAL_RE = /^B\d+$/;

export function looksLikeRawId(val: string | null | undefined): boolean {
  if (!val) return false;
  const s = val.trim();
  if (!s) return false;
  if (s.startsWith("c:") || s.startsWith("BMTC:")) return true;
  if (RAW_ID_RE.test(s)) return true;
  if (BASE62_ID_RE.test(s)) {
    const hasU = /[A-Z]/.test(s);
    const hasL = /[a-z]/.test(s);
    const hasD = /\d/.test(s);
    const trans = (s.match(/[a-z][A-Z]/g) ?? []).length;
    const upperCnt = (s.match(/[A-Z]/g) ?? []).length;
    if ((hasU && hasL && hasD) || (hasU && hasL && trans >= 1 && upperCnt >= 2)) {
      return true;
    }
  }
  return false;
}

export type RouteLookupEntry = string[];
export type RouteLookupMap = Record<string, RouteLookupEntry>;
export type StopLookupMap = Record<string, [string, string?]>;

export function resolveClientRouteKey(
  rawRouteKey: string | null | undefined,
  routeLookup: RouteLookupMap | null,
  busType: BusType,
): {
  routeNo: string;
  routeLongName: string | null;
  destination: string;
  destinationKn: string | null;
} {
  const rk = (rawRouteKey || "").trim();
  if (!rk) {
    return {
      routeNo: "Route not in timetable",
      routeLongName: null,
      destination: "Not available",
      destinationKn: null,
    };
  }
  const tildeIdx = rk.indexOf("~");
  const base = (tildeIdx >= 0 ? rk.slice(0, tildeIdx) : rk).trim();
  const variant = tildeIdx >= 0 ? rk.slice(tildeIdx + 1).trim() : "";

  if (base.startsWith("c:")) {
    const clean = base.slice(2).trim();
    return {
      routeNo: clean && !looksLikeRawId(clean) ? clean : "Route not in timetable",
      routeLongName: null,
      destination: "Not available",
      destinationKn: null,
    };
  }
  if (B_INTERNAL_RE.test(base)) {
    if (busType === "feeder") {
      return { routeNo: "Feeder run", routeLongName: "Metro Feeder / Local shuttle", destination: "Not available", destinationKn: null };
    }
    if (busType === "vajra" || busType === "ac_volvo") {
      return { routeNo: "AC service", routeLongName: "Special / Depot AC run", destination: "Not available", destinationKn: null };
    }
    if (busType === "vayu_vajra") {
      return { routeNo: "Airport service", routeLongName: "Special / Airport run", destination: "Not available", destinationKn: null };
    }
    return { routeNo: "Depot / Special run", routeLongName: "Not in public timetable", destination: "Not available", destinationKn: null };
  }
  if (routeLookup && base in routeLookup) {
    const pair = routeLookup[base];
    const short = (pair?.[0] || "").trim();
    const lng = (pair?.[1] || "").trim();
    const t0En = (pair?.[3] || "").trim();
    const t0Kn = (pair?.[4] || "").trim();
    const t1En = (pair?.[5] || "").trim();
    const t1Kn = (pair?.[6] || "").trim();
    let dest = variant === "1" ? t1En || t0En : t0En || t1En;
    let destKn = variant === "1" ? t1Kn || t0Kn : t0Kn || t1Kn;
    if (!dest && lng) {
      const parts = lng.split(/\s*(?:⇔|<->|->)\s*/);
      if (parts.length >= 2) {
        dest = (variant === "1" ? parts[0] : parts[parts.length - 1]).trim();
      }
    }
    if (short && !looksLikeRawId(short)) {
      return {
        routeNo: short,
        routeLongName: lng || null,
        destination: dest && !looksLikeRawId(dest) ? dest : "Not available",
        destinationKn: destKn && !looksLikeRawId(destKn) ? destKn : null,
      };
    }
  }
  if (!looksLikeRawId(base)) {
    return {
      routeNo: base,
      routeLongName: null,
      destination: "Not available",
      destinationKn: null,
    };
  }
  return {
    routeNo: "Route not in timetable",
    routeLongName: null,
    destination: "Not available",
    destinationKn: null,
  };
}

class IndexedDbSnapshotStore implements SnapshotStore {
  private readonly dbName = "bmtc-live-idb";
  private readonly storeName = "snapshots";

  private openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
    });
  }

  async getLatest(): Promise<{ savedAtMs: number; response: LiveResponse } | null> {
    try {
      const db = await this.openDb();
      return await new Promise((resolve) => {
        const tx = db.transaction(this.storeName, "readonly");
        const store = tx.objectStore(this.storeName);
        const req = store.get("latest");
        req.onsuccess = () => {
          db.close();
          resolve(
            (req.result as { savedAtMs: number; response: LiveResponse } | undefined) ?? null
          );
        };
        req.onerror = () => {
          db.close();
          resolve(null);
        };
      });
    } catch {
      return null;
    }
  }

  async saveLatest(savedAtMs: number, response: LiveResponse): Promise<void> {
    try {
      const db = await this.openDb();
      await new Promise<void>((resolve) => {
        const tx = db.transaction(this.storeName, "readwrite");
        const store = tx.objectStore(this.storeName);
        store.put({ savedAtMs, response }, "latest");
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          resolve();
        };
      });
    } catch {
      // Ignore IDB quota/private-browsing errors
    }
  }
}

export interface LiveChainOptions {
  fetchFn?: typeof fetch;
  snapshotStore?: SnapshotStore;
  nowMsFn?: () => number;
  maxConsecutiveFailures?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  directPositionsUrl?: string;
  directInfoUrl?: string;
  routesLookupUrl?: string;
  stopsLookupUrl?: string;
}

export function classifyClientBusType(serviceStr: string | undefined | null): {
  busType: BusType;
  tags: string[];
} {
  const s = (serviceStr || "").trim().toLowerCase();
  if (!s) return { busType: "ordinary", tags: [] };
  if (s.includes("vayu") || s.includes("kia")) {
    return { busType: "vayu_vajra", tags: ["ac", "airport"] };
  }
  if (s.includes("vajra")) {
    return { busType: "vajra", tags: ["ac"] };
  }
  if (s.includes("ac") || s.includes("volvo")) {
    return { busType: "ac_volvo", tags: ["ac"] };
  }
  if (s.includes("electric") || s === "ev") {
    return { busType: "electric", tags: ["electric"] };
  }
  if (s.includes("feeder") || s.includes("metro")) {
    return { busType: "feeder", tags: ["feeder"] };
  }
  return { busType: "ordinary", tags: [] };
}

export class LiveReliabilityChain {
  private readonly fetchFn: typeof fetch;
  private readonly snapshotStore: SnapshotStore;
  private readonly nowMsFn: () => number;
  private readonly maxFailures: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly directPositionsUrl: string;
  private readonly directInfoUrl: string;
  private readonly routesLookupUrl: string;
  private readonly stopsLookupUrl: string;

  private activeTier: LiveSourceTier = "backend_api";
  private tierFailures: Record<LiveSourceTier, number> = {
    backend_api: 0,
    vercel_proxy: 0,
    browser_direct: 0,
    indexeddb_cache: 0,
  };
  private tierCooldownUntilMs: Record<LiveSourceTier, number> = {
    backend_api: 0,
    vercel_proxy: 0,
    browser_direct: 0,
    indexeddb_cache: 0,
  };
  private routeLookupCache: RouteLookupMap | null = null;
  private stopLookupCache: StopLookupMap | null = null;
  private cachedDirectRaw: {
    fetchedAtMs: number;
    buses: Bus[];
    filterCounts: Record<string, number>;
  } | null = null;

  constructor(opts: LiveChainOptions = {}) {
    this.fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init));
    this.snapshotStore = opts.snapshotStore ?? new IndexedDbSnapshotStore();
    this.nowMsFn = opts.nowMsFn ?? (() => Date.now());
    this.maxFailures = opts.maxConsecutiveFailures ?? 2;
    this.baseBackoffMs = opts.baseBackoffMs ?? 15000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 120000;
    this.directPositionsUrl =
      opts.directPositionsUrl ?? "https://maps.reclaim.city/bengaluru/rt/vehicle_positions.json";
    this.directInfoUrl =
      opts.directInfoUrl ?? "https://maps.reclaim.city/bengaluru/rt/vehicles_info.json";
    this.routesLookupUrl = opts.routesLookupUrl ?? "/data/routes_lookup.json";
    this.stopsLookupUrl = opts.stopsLookupUrl ?? "/data/stops_lookup.json";
  }

  getActiveTier(): LiveSourceTier {
    return this.activeTier;
  }

  private recordFailure(tier: LiveSourceTier): void {
    const fails = (this.tierFailures[tier] || 0) + 1;
    this.tierFailures[tier] = fails;
    if (fails >= this.maxFailures) {
      const shift = Math.min(4, fails - this.maxFailures);
      const backoff = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** shift);
      this.tierCooldownUntilMs[tier] = this.nowMsFn() + backoff;
    }
  }

  private recordSuccess(tier: LiveSourceTier): void {
    this.tierFailures[tier] = 0;
    this.tierCooldownUntilMs[tier] = 0;
    this.activeTier = tier;
  }

  private isCoolingDown(tier: LiveSourceTier): boolean {
    return this.nowMsFn() < (this.tierCooldownUntilMs[tier] || 0);
  }

  private async ensureRouteLookup(signal?: AbortSignal): Promise<RouteLookupMap | null> {
    if (this.routeLookupCache) return this.routeLookupCache;
    try {
      const resp = await this.fetchFn(this.routesLookupUrl, {
        signal,
        headers: { Accept: "application/json" },
      });
      if (resp.ok) {
        this.routeLookupCache = (await resp.json()) as RouteLookupMap;
        return this.routeLookupCache;
      }
    } catch {
      // Optional enrichment asset
    }
    return null;
  }

  private async ensureStopLookup(signal?: AbortSignal): Promise<StopLookupMap | null> {
    if (this.stopLookupCache) return this.stopLookupCache;
    try {
      const resp = await this.fetchFn(this.stopsLookupUrl, {
        signal,
        headers: { Accept: "application/json" },
      });
      if (resp.ok) {
        this.stopLookupCache = (await resp.json()) as StopLookupMap;
        return this.stopLookupCache;
      }
    } catch {
      // Optional enrichment asset
    }
    return null;
  }

  private sanitizeBuses(
    buses: Bus[],
    routeLookup: RouteLookupMap | null,
    stopLookup: StopLookupMap | null
  ): void {
    for (const b of buses) {
      if (b.route_no && looksLikeRawId(b.route_no)) {
        const res = resolveClientRouteKey(b.route_no, routeLookup, b.bus_type);
        b.route_no = res.routeNo;
        if (!b.route_long_name && res.routeLongName) b.route_long_name = res.routeLongName;
      }
      if (b.destination && looksLikeRawId(b.destination)) {
        const sid = b.destination.trim();
        const hit = stopLookup?.[sid];
        if (hit && hit[0] && !looksLikeRawId(hit[0])) {
          b.destination = hit[0];
          if (!b.destination_kn && hit[1]) b.destination_kn = hit[1];
        } else {
          b.destination = "Not available";
        }
      }
    }
  }

  private async fetchDirectReclaim(
    bbox: [number, number, number, number],
    qs: URLSearchParams,
    signal?: AbortSignal
  ): Promise<LiveResponse> {
    const nowMs = this.nowMsFn();
    if (!this.cachedDirectRaw || nowMs - this.cachedDirectRaw.fetchedAtMs > 8000) {
      const [posResp, infoResp, lookup] = await Promise.all([
        this.fetchFn(this.directPositionsUrl, { signal }),
        this.fetchFn(this.directInfoUrl, { signal }).catch(() => null),
        this.ensureRouteLookup(signal),
      ]);
      void this.ensureStopLookup(signal);
      if (!posResp.ok) {
        throw new Error(`Direct feed HTTP ${posResp.status}`);
      }
      const posJson = (await posResp.json()) as {
        header?: { timestamp?: number };
        entity?: Array<{
          id?: string;
          vehicle?: {
            vehicle?: { id?: string; label?: string; licensePlate?: string };
            trip?: { routeId?: string; tripId?: string };
            position?: { latitude?: number; longitude?: number; bearing?: number };
            timestamp?: number;
          };
        }>;
      };
      const infoJson =
        infoResp && infoResp.ok
          ? ((await infoResp.json()) as { v?: Record<string, { service?: string }> } & Record<string, { service?: string }>)
          : {};
      const infoMap: Record<string, { service?: string }> =
        (infoJson && typeof infoJson.v === "object" && infoJson.v !== null ? infoJson.v : infoJson) as Record<
          string,
          { service?: string }
        >;

      const entities = posJson.entity || [];
      if (!Array.isArray(entities) || entities.length === 0) {
        throw new Error("Direct feed returned 0 vehicles");
      }

      const nowSec = Math.floor(nowMs / 1000);
      const buses: Bus[] = [];
      const fc: Record<string, number> = { in_service: 0, ac: 0, non_ac: 0 };
      for (const ent of entities) {
        const vw = ent.vehicle;
        const pos = vw?.position;
        if (!vw || !pos || typeof pos.latitude !== "number" || typeof pos.longitude !== "number") {
          continue;
        }
        const vehNo =
          vw.vehicle?.id || vw.vehicle?.label || vw.vehicle?.licensePlate || ent.id || "";
        if (!vehNo) continue;
        const info = infoMap[vehNo];
        const { busType, tags } = classifyClientBusType(info?.service);
        const { routeNo, routeLongName, destination, destinationKn } = resolveClientRouteKey(
          vw.trip?.routeId,
          lookup,
          busType
        );
        const tsSec = Number(vw.timestamp || posJson.header?.timestamp || nowSec);
        const ageSec = Math.max(0, nowSec - tsSec);
        fc.in_service += 1;
        fc[busType] = (fc[busType] || 0) + 1;
        if (tags.includes("ac")) fc.ac += 1;
        else fc.non_ac += 1;

        buses.push({
          vehicle_no: vehNo,
          route_no: routeNo,
          route_id: null,
          route_long_name: routeLongName,
          trip_id: null,
          lat: Number(pos.latitude.toFixed(5)),
          lon: Number(pos.longitude.toFixed(5)),
          heading: typeof pos.bearing === "number" ? pos.bearing : null,
          speed: null,
          updated_at: new Date(tsSec * 1000).toISOString(),
          fix_timestamp: tsSec,
          fix_age_seconds: ageSec,
          stale_fix: ageSec >= 180,
          bus_type: busType,
          tags,
          in_service: true,
          destination,
          destination_kn: destinationKn,
          source: "browser_direct",
        });
      }
      this.cachedDirectRaw = { fetchedAtMs: nowMs, buses, filterCounts: fc };
    }

    const [minLon, minLat, maxLon, maxLat] = bbox;
    const typesRaw = (qs.get("types") || "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    const rtQuery = (qs.get("route") || "").trim().toLowerCase();

    const filtered = this.cachedDirectRaw.buses.filter((b) => {
      if (b.lon < minLon || b.lon > maxLon || b.lat < minLat || b.lat > maxLat) {
        return false;
      }
      if (rtQuery && !(b.route_no || "").toLowerCase().includes(rtQuery)) {
        return false;
      }
      if (typesRaw.length > 0) {
        const isAc = b.tags.includes("ac") || b.bus_type === "vajra" || b.bus_type === "vayu_vajra" || b.bus_type === "ac_volvo";
        const ok = typesRaw.some(
          (tok) =>
            (tok === "ac" && isAc) ||
            (tok === "non_ac" && !isAc) ||
            (tok === "low_floor" && b.bus_type === "low_floor") ||
            tok === b.bus_type
        );
        if (!ok) return false;
      }
      return true;
    });

    return {
      buses: filtered,
      count: filtered.length,
      total_count: this.cachedDirectRaw.buses.length,
      in_service_count: this.cachedDirectRaw.filterCounts.in_service,
      filter_counts: this.cachedDirectRaw.filterCounts,
      depots: [],
      stale: false,
      age_seconds: Math.round((nowMs - this.cachedDirectRaw.fetchedAtMs) / 1000),
      updated_at: new Date(this.cachedDirectRaw.fetchedAtMs).toISOString(),
      source: "browser_direct",
      credit: "reclaim.city",
    };
  }

  private async tryEndpoint(
    url: string,
    tier: "backend_api" | "vercel_proxy",
    signal?: AbortSignal
  ): Promise<LiveResponse> {
    const resp = await this.fetchFn(url, {
      signal,
      headers: { Accept: "application/json" },
    });
    if (!resp.ok) {
      throw new Error(`${tier} HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as LiveResponse;
    if (!Array.isArray(data.buses)) {
      throw new Error(`${tier} invalid JSON shape`);
    }
    if (data.paused) {
      return data;
    }
    if (data.count === 0 && data.total_count === 0 && data.stale) {
      throw new Error(`${tier} empty stale snapshot`);
    }
    const srcLabel = data.source || tier;
    data.source = srcLabel;
    for (const b of data.buses) {
      if (!b.source) b.source = srcLabel;
    }
    this.sanitizeBuses(data.buses, this.routeLookupCache, this.stopLookupCache);
    return data;
  }

  async fetchLiveWithFallback(
    bbox: [number, number, number, number],
    qs: URLSearchParams,
    backendBaseUrl: string,
    signal?: AbortSignal
  ): Promise<LiveFetchResult> {
    const queryStr = qs.toString();
    const backendUrl = `${backendBaseUrl}/api/live?${queryStr}`;
    const proxyUrl = `/api/live-proxy?${queryStr}`;
    const sameOriginProxyDup = !backendBaseUrl;

    // 1. Try primary backend (/api/live) unless cooling down (once cooldown expires, automatically probes recovery)
    if (!this.isCoolingDown("backend_api")) {
      try {
        const res = await this.tryEndpoint(backendUrl, "backend_api", signal);
        if (res.paused) {
          this.activeTier = "backend_api";
          return {
            response: res,
            activeTier: "backend_api",
            backendDown: false,
            sourceLabel: "Live tracking is paused",
          };
        }
        this.recordSuccess("backend_api");
        void this.snapshotStore.saveLatest(this.nowMsFn(), res);
        return {
          response: res,
          activeTier: "backend_api",
          backendDown: false,
          sourceLabel: res.source === "reclaim_gtfs_rt" ? "GTFS-RT fallback (server)" : "Backend live feed",
        };
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") throw err;
        this.recordFailure("backend_api");
      }
    }

    // 2. Try Vercel serverless proxy (/api/live-proxy) with CDN short cache
    if (!this.isCoolingDown("vercel_proxy") && (!sameOriginProxyDup || this.tierFailures.backend_api > 0)) {
      try {
        const res = await this.tryEndpoint(proxyUrl, "vercel_proxy", signal);
        this.recordSuccess("vercel_proxy");
        void this.snapshotStore.saveLatest(this.nowMsFn(), res);
        return {
          response: res,
          activeTier: "vercel_proxy",
          backendDown: !sameOriginProxyDup,
          sourceLabel: "Vercel live proxy",
        };
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") throw err;
        this.recordFailure("vercel_proxy");
      }
    }

    // 3. Direct CORS-enabled browser fetch from reclaim.city/rt/*
    if (!this.isCoolingDown("browser_direct")) {
      try {
        const res = await this.fetchDirectReclaim(bbox, qs, signal);
        this.recordSuccess("browser_direct");
        void this.snapshotStore.saveLatest(this.nowMsFn(), res);
        return {
          response: res,
          activeTier: "browser_direct",
          backendDown: true,
          sourceLabel: "Direct reclaim.city feed",
        };
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") throw err;
        this.recordFailure("browser_direct");
      }
    }

    // 4. Last snapshot from IndexedDB (strictly marked stale, single source)
    const cached = await this.snapshotStore.getLatest();
    if (cached && cached.response && cached.response.buses.length > 0) {
      const [minLon, minLat, maxLon, maxLat] = bbox;
      const ageS = Math.max(0, Math.round((this.nowMsFn() - cached.savedAtMs) / 1000));
      const subset = cached.response.buses
        .filter((b) => b.lon >= minLon && b.lon <= maxLon && b.lat >= minLat && b.lat <= maxLat)
        .map((b) => ({ ...b, source: "indexeddb_cache", stale_fix: true }));
      this.sanitizeBuses(subset, this.routeLookupCache, this.stopLookupCache);
      this.activeTier = "indexeddb_cache";
      return {
        response: {
          ...cached.response,
          buses: subset,
          count: subset.length,
          stale: true,
          age_seconds: (cached.response.age_seconds ?? 0) + ageS,
          source: "indexeddb_cache",
        },
        activeTier: "indexeddb_cache",
        backendDown: true,
        sourceLabel: "Offline IndexedDB cache (stale)",
      };
    }

    throw new Error("All live sources unavailable (backend, proxy, direct, and cache).");
  }
}
