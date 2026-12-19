import { APP_CONFIG } from "../config";
import { classifyBusRecord, type Bus, type BusType } from "../types/bus";

export const GRID_CELL_DEG = 0.02;

export type CompactBusRow = [
  string, // 0: vehicle_no
  string | number, // 1: route_no (index into rnos or string)
  number, // 2: lat
  number, // 3: lon
  number | null, // 4: heading
  number | null, // 5: speed
  string | number, // 6: type_key (index into tkeys or string)
  string, // 7: flags (may end with '~' if stale_fix)
  number, // 8: fix_timestamp or delta from ts_base
  string | number, // 9: route_id (index into rids or string)
  string | number, // 10: model_id (index into models or string)
];

export interface CompactStreamPayload {
  v: number;
  seq: number;
  source: string;
  stale: boolean;
  age_s: number | null;
  total: number;
  ts_base?: number;
  ll_scale?: number;
  rnos?: string[];
  tkeys?: string[];
  rids?: string[];
  models?: string[];
  counts: Record<string, number>;
  rows?: CompactBusRow[];
  upsert?: CompactBusRow[];
  remove?: string[];
}

export function gridCellFor(lon: number, lat: number, cellDeg = GRID_CELL_DEG): string {
  return `${Math.floor(lon / cellDeg)}:${Math.floor(lat / cellDeg)}`;
}

export function computeBufferedGridCells(
  bbox: [number, number, number, number],
  panVelLon = 0,
  panVelLat = 0,
  cellDeg = GRID_CELL_DEG,
): { cells: string[]; isCityWide: boolean } {
  const [minLon, minLat, maxLon, maxLat] = bbox;
  const w = Math.max(0.01, maxLon - minLon);
  const h = Math.max(0.01, maxLat - minLat);

  // If viewport covers almost all of Bengaluru (>0.45 deg span), use citywide compact stream
  if (w > 0.42 || h > 0.42) {
    return { cells: [], isCityWide: true };
  }

  // 65% symmetric buffer ring + directional look-ahead boost along pan direction
  const padLeft = w * (0.65 + (panVelLon < -0.002 ? 0.6 : 0));
  const padRight = w * (0.65 + (panVelLon > 0.002 ? 0.6 : 0));
  const padBottom = h * (0.65 + (panVelLat < -0.002 ? 0.6 : 0));
  const padTop = h * (0.65 + (panVelLat > 0.002 ? 0.6 : 0));

  const gx0 = Math.floor((minLon - padLeft) / cellDeg);
  const gx1 = Math.floor((maxLon + padRight) / cellDeg);
  const gy0 = Math.floor((minLat - padBottom) / cellDeg);
  const gy1 = Math.floor((maxLat + padTop) / cellDeg);

  if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) > 160) {
    return { cells: [], isCityWide: true };
  }

  const cells: string[] = [];
  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gy = gy0; gy <= gy1; gy++) {
      cells.push(`${gx}:${gy}`);
    }
  }
  return { cells, isCityWide: false };
}

export function decodeCompactBusRow(
  row: CompactBusRow,
  tables?: Pick<CompactStreamPayload, "ts_base" | "ll_scale" | "rnos" | "tkeys" | "rids" | "models">,
): Bus {
  const llScale = tables?.ll_scale ?? 0;
  const latVal = llScale > 0 ? 12.0 + Number(row[2]) / llScale : Number(row[2]);
  const lonVal = llScale > 0 ? 77.0 + Number(row[3]) / llScale : Number(row[3]);
  const rawFlagsClean = (row[7] || "").replace(/~/g, "");
  const isStale = (row[7] || "").includes("~");
  const routeNo =
    typeof row[1] === "number" && tables?.rnos
      ? tables.rnos[row[1]] || ""
      : String(row[1] || "");
  const typeKey =
    typeof row[6] === "number" && tables?.tkeys
      ? tables.tkeys[row[6]] || "ordinary"
      : String(row[6] || "ordinary");
  const routeId =
    typeof row[9] === "number" && tables?.rids
      ? tables.rids[row[9]] || ""
      : String(row[9] || "");
  const modelId =
    typeof row[10] === "number" && tables?.models
      ? tables.models[row[10]] || ""
      : String(row[10] || "");
  const infoHint: Record<string, unknown> = {};
  if (typeKey === "vajra") infoHint.service = "Vajra (AC)";
  else if (typeKey === "vayu_vajra") infoHint.service = "Vayu Vajra (airport)";
  else if (typeKey === "feeder") infoHint.service = "Metro feeder";
  else if (typeKey === "express") infoHint.service = "Express";
  else if (typeKey === "ac_volvo") infoHint.ac = true;

  const classified = classifyBusRecord(row[0], rawFlagsClean, infoHint);
  const nowSec = Math.floor(Date.now() / 1000);
  const rawTs = Number(row[8] ?? 0);
  const fixTs =
    tables?.ts_base && rawTs < 1_000_000_000 ? tables.ts_base + rawTs : rawTs || nowSec;
  const ageS = Math.max(0, nowSec - fixTs);

  return {
    vehicle_no: row[0],
    plate_formatted: classified.plate_formatted,
    route_no: routeNo || null,
    route_id: routeId || null,
    lat: Math.round(latVal * 100000) / 100000,
    lon: Math.round(lonVal * 100000) / 100000,
    heading: row[4],
    speed: row[5],
    updated_at: new Date(fixTs * 1000).toISOString(),
    fix_timestamp: fixTs,
    fix_age_seconds: ageS,
    stale_fix: isStale || ageS >= APP_CONFIG.staleFixSeconds,
    bus_type: (typeKey === "express" ? "ordinary" : typeKey) as BusType,
    type_key: typeKey,
    service_family: classified.service_family,
    ac: classified.ac,
    powertrain: classified.powertrain,
    low_floor: classified.low_floor,
    raw_flags: rawFlagsClean,
    tags: classified.tags,
    service_status: classified.status,
    in_service: classified.status !== "out_of_service",
    model_id: modelId || undefined,
  };
}

export interface StreamUpdateEvent {
  buses: Bus[];
  counts: Record<string, number>;
  totalCount: number;
  source: string;
  stale: boolean;
  ageSeconds: number | null;
  activeCells: number;
  bytesPerSec: number;
  latencyMs: number;
}

export class LiveDeltaStreamClient {
  private busCache = new Map<string, Bus>();
  private es: EventSource | null = null;
  private currentCellsKey = "__init__";
  private subscribedCellSet = new Set<string>();
  private isCityWide = true;
  private lastCenter: [number, number] | null = null;
  private byteSamples: Array<{ t: number; b: number }> = [];
  private unsupported = false;
  private onUpdate: (ev: StreamUpdateEvent) => void;
  private onUnsupported: () => void;

  constructor(
    onUpdate: (ev: StreamUpdateEvent) => void,
    onUnsupported: () => void,
  ) {
    this.onUpdate = onUpdate;
    this.onUnsupported = onUnsupported;
  }

  isSupportedAndActive(): boolean {
    return !this.unsupported && typeof EventSource !== "undefined";
  }

  getCachedBusesInBbox(bbox: [number, number, number, number]): Bus[] {
    const [minLon, minLat, maxLon, maxLat] = bbox;
    const out: Bus[] = [];
    for (const b of this.busCache.values()) {
      if (b.lon >= minLon && b.lon <= maxLon && b.lat >= minLat && b.lat <= maxLat) {
        out.push(b);
      }
    }
    return out;
  }

  getMetrics(): { bytesPerSec: number; cachedBuses: number; activeCells: number } {
    const now = performance.now();
    this.byteSamples = this.byteSamples.filter((s) => now - s.t <= 10000);
    const totalBytes = this.byteSamples.reduce((acc, s) => acc + s.b, 0);
    return {
      bytesPerSec: Math.round(totalBytes / 10),
      cachedBuses: this.busCache.size,
      activeCells: this.isCityWide ? 0 : this.subscribedCellSet.size,
    };
  }

  updateViewport(
    bbox: [number, number, number, number],
    center: [number, number],
    includeOutOfService: boolean,
  ): void {
    if (this.unsupported || typeof EventSource === "undefined") return;

    const velLon = this.lastCenter ? center[0] - this.lastCenter[0] : 0;
    const velLat = this.lastCenter ? center[1] - this.lastCenter[1] : 0;
    this.lastCenter = center;

    const { cells, isCityWide } = computeBufferedGridCells(bbox, velLon, velLat);
    this.isCityWide = isCityWide;
    const nextKey = isCityWide ? `city:${includeOutOfService ? 1 : 0}` : `${cells.join(",")}:${includeOutOfService ? 1 : 0}`;
    if (nextKey === this.currentCellsKey && this.es) return;

    this.currentCellsKey = nextKey;
    this.subscribedCellSet = new Set(cells);

    // Stop retaining buses that fell outside the buffered ring when zoomed in
    if (!isCityWide) {
      for (const [veh, b] of this.busCache) {
        if (!this.subscribedCellSet.has(gridCellFor(b.lon, b.lat))) {
          this.busCache.delete(veh);
        }
      }
    }

    this.close();
    const qs = new URLSearchParams();
    if (!isCityWide && cells.length > 0) qs.set("cells", cells.join(","));
    if (includeOutOfService) qs.set("include_out_of_service", "1");
    const url = `${APP_CONFIG.apiBaseUrl}/api/live/stream?${qs.toString()}`;
    const es = new EventSource(url);
    this.es = es;

    const handlePayload = (rawStr: string, isFull: boolean) => {
      const t0 = performance.now();
      this.byteSamples.push({ t: t0, b: rawStr.length });
      const data = JSON.parse(rawStr) as CompactStreamPayload;
      if (isFull && data.rows) {
        if (isCityWide) {
          this.busCache.clear();
        } else {
          for (const [veh, b] of this.busCache) {
            if (this.subscribedCellSet.has(gridCellFor(b.lon, b.lat))) {
              this.busCache.delete(veh);
            }
          }
        }
        for (const r of data.rows) {
          const decoded = decodeCompactBusRow(r, data);
          this.busCache.set(decoded.vehicle_no, decoded);
        }
      } else {
        if (data.remove) {
          for (const veh of data.remove) this.busCache.delete(veh);
        }
        if (data.upsert) {
          for (const r of data.upsert) {
            const decoded = decodeCompactBusRow(r, data);
            this.busCache.set(decoded.vehicle_no, decoded);
          }
        }
      }

      this.onUpdate({
        buses: Array.from(this.busCache.values()),
        counts: data.counts ?? {},
        totalCount: data.total ?? this.busCache.size,
        source: data.source || "reclaim_primary",
        stale: Boolean(data.stale),
        ageSeconds: data.age_s ?? null,
        activeCells: isCityWide ? 0 : this.subscribedCellSet.size,
        bytesPerSec: this.getMetrics().bytesPerSec,
        latencyMs: Math.round((performance.now() - t0) * 10) / 10,
      });
    };

    es.addEventListener("snapshot", (ev) => {
      handlePayload((ev as MessageEvent).data, true);
    });
    es.addEventListener("delta", (ev) => {
      handlePayload((ev as MessageEvent).data, false);
    });
    es.onerror = () => {
      this.close();
      this.unsupported = true;
      this.onUnsupported();
    };
  }

  close(): void {
    if (this.es) {
      this.es.close();
      this.es = null;
    }
  }
}
