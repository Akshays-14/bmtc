import type { Bus, BusType } from "../types/bus.ts";
import busModelsCfg from "../../../shared/bus_models.json" with { type: "json" };
import fleetSeriesCfg from "../../../shared/fleet_series.json" with { type: "json" };

export type LodLevel = "dots" | "low" | "boards" | "plates";

export interface ModelManifestEntry {
  id: string;
  file: string;
  label?: string;
  license?: string;
  busTypes?: string[];
  boardMeshes?: {
    front?: string;
    rear?: string;
    side?: string;
  };
  plateMesh?: string;
  bodyMesh?: string;
  glassMesh?: string;
  wheelsMesh?: string;
  lengthMeters?: number;
  forwardAxis?: string;
}

export interface ModelManifest {
  version: string;
  sourcePolicy?: string;
  dracoDecoderPath?: string;
  models: ModelManifestEntry[];
}

export type AtlasCellStyle = "board" | "rear" | "plate";

export interface AtlasEntry {
  key: string;
  cellIndex: number;
  style: AtlasCellStyle;
  badgeText: string;
  mainText: string;
}

const REG_PLATE_RE = /^([A-Z]{2})(\d{2})([A-Z]{1,3})(\d{4})$/;

export function normalizeAngleDeg(deg: number): number {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

export function shortestAngleDeltaDeg(fromDeg: number, toDeg: number): number {
  const diff = normalizeAngleDeg(toDeg) - normalizeAngleDeg(fromDeg);
  if (diff > 180) return diff - 360;
  if (diff <= -180) return diff + 360;
  return diff;
}

export function smoothBearingDeg(
  prevDeg: number,
  nextDeg: number,
  t: number,
): number {
  const clamped = Math.max(0, Math.min(1, t));
  return normalizeAngleDeg(prevDeg + shortestAngleDeltaDeg(prevDeg, nextDeg) * clamped);
}

export function bearingBetweenDeg(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const y = Math.sin(dl) * Math.cos(p2);
  const x =
    Math.cos(p1) * Math.sin(p2) -
    Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return normalizeAngleDeg((Math.atan2(y, x) * 180) / Math.PI);
}

export function formatPlateText(rawVehicleNo: string): string {
  const clean = (rawVehicleNo || "").trim().toUpperCase();
  const compact = clean.replace(/\s+/g, "");
  const m = REG_PLATE_RE.exec(compact);
  if (m) {
    return `${m[1]} ${m[2]} ${m[3]} ${m[4]}`;
  }
  return clean || "UNKNOWN";
}

export function resolveDestinationLabel(
  bus: Pick<Bus, "destination" | "destination_kn">,
  lang: "en" | "kn",
): string {
  if (lang === "kn" && bus.destination_kn && bus.destination_kn.trim()) {
    return bus.destination_kn.trim();
  }
  if (bus.destination && bus.destination.trim()) {
    return bus.destination.trim();
  }
  return "Not available";
}

export function getLodLevel(zoom: number): LodLevel {
  if (zoom < 15.0) return "dots";
  if (zoom < 16.5) return "low";
  if (zoom < 17.5) return "boards";
  return "plates";
}

export type ModelSetKind = "original" | "private";

export function stableHashU32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

export interface RawSurfaceBuffers {
  positions: ArrayLike<number>;
  normals?: ArrayLike<number>;
  uvs?: ArrayLike<number>;
  indices?: ArrayLike<number> | null;
}

export interface SplitGeometryData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
}

function buildIndexedPart(
  pos: number[],
  norm: number[],
  uv: number[],
): SplitGeometryData | null {
  if (pos.length === 0) return null;
  const vertCount = pos.length / 3;
  const indices = new Uint32Array(vertCount);
  for (let i = 0; i < vertCount; i++) indices[i] = i;
  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(norm),
    uvs: new Float32Array(uv),
    indices,
  };
}

/**
 * Split unified board_surface mesh (3 quads: front z > +1, rear z < -1, side x > +0.5)
 * by triangle centroid without mutating geometry coordinates or UVs.
 */
export function splitBoardSurfaceQuads(raw: RawSurfaceBuffers): {
  front: SplitGeometryData | null;
  rear: SplitGeometryData | null;
  side: SplitGeometryData | null;
} {
  const { positions, normals, uvs, indices } = raw;
  const buckets: Record<"front" | "rear" | "side", { p: number[]; n: number[]; u: number[] }> = {
    front: { p: [], n: [], u: [] },
    rear: { p: [], n: [], u: [] },
    side: { p: [], n: [], u: [] },
  };

  const triCount = indices ? Math.floor(indices.length / 3) : Math.floor(positions.length / 9);
  for (let t = 0; t < triCount; t++) {
    const i0 = indices ? indices[t * 3] : t * 3;
    const i1 = indices ? indices[t * 3 + 1] : t * 3 + 1;
    const i2 = indices ? indices[t * 3 + 2] : t * 3 + 2;

    const cx = (positions[i0 * 3] + positions[i1 * 3] + positions[i2 * 3]) / 3;
    const cz = (positions[i0 * 3 + 2] + positions[i1 * 3 + 2] + positions[i2 * 3 + 2]) / 3;

    let target: "front" | "rear" | "side";
    if (cz > 1.0) target = "front";
    else if (cz < -1.0) target = "rear";
    else if (cx > 0.5) target = "side";
    else target = cz >= 0 ? "front" : "rear";

    const b = buckets[target];
    for (const vi of [i0, i1, i2]) {
      b.p.push(positions[vi * 3], positions[vi * 3 + 1], positions[vi * 3 + 2]);
      if (normals) b.n.push(normals[vi * 3], normals[vi * 3 + 1], normals[vi * 3 + 2]);
      else b.n.push(0, 0, target === "rear" ? -1 : 1);
      if (uvs) b.u.push(uvs[vi * 2], uvs[vi * 2 + 1]);
      else b.u.push(0, 0);
    }
  }

  return {
    front: buildIndexedPart(buckets.front.p, buckets.front.n, buckets.front.u),
    rear: buildIndexedPart(buckets.rear.p, buckets.rear.n, buckets.rear.u),
    side: buildIndexedPart(buckets.side.p, buckets.side.n, buckets.side.u),
  };
}

/**
 * Split unified plate_surface mesh (2 quads: front z > 0, rear z < 0) by triangle centroid.
 */
export function splitPlateSurfaceQuads(raw: RawSurfaceBuffers): {
  front: SplitGeometryData | null;
  rear: SplitGeometryData | null;
} {
  const { positions, normals, uvs, indices } = raw;
  const front = { p: [] as number[], n: [] as number[], u: [] as number[] };
  const rear = { p: [] as number[], n: [] as number[], u: [] as number[] };

  const triCount = indices ? Math.floor(indices.length / 3) : Math.floor(positions.length / 9);
  for (let t = 0; t < triCount; t++) {
    const i0 = indices ? indices[t * 3] : t * 3;
    const i1 = indices ? indices[t * 3 + 1] : t * 3 + 1;
    const i2 = indices ? indices[t * 3 + 2] : t * 3 + 2;
    const cz = (positions[i0 * 3 + 2] + positions[i1 * 3 + 2] + positions[i2 * 3 + 2]) / 3;
    const b = cz >= 0 ? front : rear;
    for (const vi of [i0, i1, i2]) {
      b.p.push(positions[vi * 3], positions[vi * 3 + 1], positions[vi * 3 + 2]);
      if (normals) b.n.push(normals[vi * 3], normals[vi * 3 + 1], normals[vi * 3 + 2]);
      else b.n.push(0, 0, cz >= 0 ? 1 : -1);
      if (uvs) b.u.push(uvs[vi * 2], uvs[vi * 2 + 1]);
      else b.u.push(0, 0);
    }
  }
  return {
    front: buildIndexedPart(front.p, front.n, front.u),
    rear: buildIndexedPart(rear.p, rear.n, rear.u),
  };
}

interface FleetSeriesRule {
  id: string;
  pattern: string;
  min_number?: number;
  max_number?: number;
  ac?: boolean | null;
  model: string;
  model_original?: string;
  confidence: number;
  evidence: string;
}

function extractKaNumber(reg: string): number | null {
  const m = /^KA\d{2}[A-Z]{1,3}(\d{4})$/.exec(reg) || /(\d+)$/.exec(reg);
  return m ? Number(m[1]) : null;
}

export function resolveModelWithEvidence(
  bus: Pick<Bus, "bus_type" | "model_id" | "vehicle_no" | "ac" | "raw_flags">,
  availableModelIds?: ReadonlySet<string>,
  modelSet: ModelSetKind = "original",
): { modelId: string; verified: boolean; evidence: string } {
  const setsCfg = (busModelsCfg as {
    sets?: Record<
      string,
      {
        default_model?: string;
        by_bus_type?: Record<string, string>;
      }
    >;
  }).sets;
  const activeCfg = setsCfg?.[modelSet] ?? {
    default_model: busModelsCfg.default_model,
    by_bus_type: busModelsCfg.by_bus_type as Record<string, string>,
  };
  const defaultId =
    activeCfg.default_model ||
    (modelSet === "private" ? "ordinary-bs4" : "city-ordinary");

  const cleanVeh = (bus.vehicle_no || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const isAc = Boolean(
    bus.ac ||
      (bus.raw_flags || "").replace(/hb/g, "").includes("a") ||
      bus.bus_type === "vajra" ||
      bus.bus_type === "vayu_vajra" ||
      bus.bus_type === "ac_volvo",
  );
  const num = cleanVeh ? extractKaNumber(cleanVeh) : null;

  let candidate: string | null = null;
  let verified = false;
  let evidence = "service_default";

  const rules = (fleetSeriesCfg as { rules?: FleetSeriesRule[] }).rules ?? [];
  if (cleanVeh) {
    for (const rule of rules) {
      if (rule.evidence !== "code" && rule.evidence !== "ground_truth") continue;
      if (rule.ac !== undefined && rule.ac !== null && Boolean(rule.ac) !== isAc) {
        continue;
      }
      const re = new RegExp(rule.pattern);
      if (!re.test(cleanVeh)) continue;
      if (rule.min_number !== undefined && (num === null || num < rule.min_number)) {
        continue;
      }
      if (rule.max_number !== undefined && (num === null || num > rule.max_number)) {
        continue;
      }
      candidate =
        modelSet === "private"
          ? rule.model
          : rule.model_original || defaultId;
      verified = true;
      evidence = rule.evidence;
      break;
    }
  }

  if (!candidate) {
    if (
      modelSet === "original" &&
      bus.model_id &&
      bus.model_id.trim() &&
      (!availableModelIds || availableModelIds.has(bus.model_id.trim()))
    ) {
      candidate = bus.model_id.trim();
    } else {
      candidate = activeCfg.by_bus_type?.[bus.bus_type as BusType] || defaultId;
    }
  }

  if (availableModelIds && !availableModelIds.has(candidate)) {
    const typeFallback = activeCfg.by_bus_type?.[bus.bus_type as BusType] || defaultId;
    candidate = availableModelIds.has(typeFallback)
      ? typeFallback
      : availableModelIds.has(defaultId)
        ? defaultId
        : candidate;
  }

  return { modelId: candidate, verified, evidence };
}

export function resolveModelId(
  bus: Pick<Bus, "bus_type" | "model_id" | "vehicle_no" | "ac" | "raw_flags">,
  availableModelIds?: ReadonlySet<string>,
  modelSet: ModelSetKind = "original",
): string {
  return resolveModelWithEvidence(bus, availableModelIds, modelSet).modelId;
}

export function select3DBusesWithCap<T extends Pick<Bus, "vehicle_no" | "lat" | "lon">>(
  buses: readonly T[],
  centerLon: number,
  centerLat: number,
  maxCap: number,
  selectedVehicleNo?: string | null,
): { buses3d: T[]; dotFallbackVehicleNos: Set<string> } {
  const cap = Math.max(0, Math.floor(maxCap));
  if (cap === 0 || buses.length === 0) {
    return {
      buses3d: [],
      dotFallbackVehicleNos: new Set(buses.map((b) => b.vehicle_no)),
    };
  }

  const cosLat = Math.cos((centerLat * Math.PI) / 180);
  const selUpper = selectedVehicleNo ? selectedVehicleNo.trim().toUpperCase() : null;

  const scored = buses.map((bus) => {
    const isSel = selUpper !== null && bus.vehicle_no.toUpperCase() === selUpper;
    const dLat = bus.lat - centerLat;
    const dLon = (bus.lon - centerLon) * cosLat;
    const distSq = isSel ? -1 : dLat * dLat + dLon * dLon;
    return { bus, distSq };
  });

  scored.sort((a, b) => a.distSq - b.distSq);
  const buses3d = scored.slice(0, cap).map((item) => item.bus);
  const dotFallbackVehicleNos =
    buses.length <= cap
      ? new Set<string>()
      : new Set(scored.slice(cap).map((item) => item.bus.vehicle_no));
  return { buses3d, dotFallbackVehicleNos };
}

/**
 * Pure LRU cell allocator for a shared texture atlas grid.
 * Reuses existing cells without redrawing and evicts the least-recently-used cell cleanly.
 */
export class LabelAtlasLRUCache {
  readonly capacity: number;
  private entries = new Map<string, AtlasEntry>();
  private freeCells: number[] = [];

  constructor(capacity: number) {
    this.capacity = Math.max(1, capacity);
    for (let i = this.capacity - 1; i >= 0; i--) {
      this.freeCells.push(i);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  acquire(
    key: string,
    style: AtlasCellStyle,
    badgeText: string,
    mainText: string,
  ): { entry: AtlasEntry; needsDraw: boolean; evictedKey: string | null } {
    const existing = this.entries.get(key);
    if (existing) {
      // Refresh recency in Map insertion order
      this.entries.delete(key);
      this.entries.set(key, existing);
      return { entry: existing, needsDraw: false, evictedKey: null };
    }

    let cellIndex: number;
    let evictedKey: string | null = null;

    if (this.freeCells.length > 0) {
      cellIndex = this.freeCells.pop()!;
    } else {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) {
        cellIndex = 0;
      } else {
        const oldest = this.entries.get(oldestKey)!;
        this.entries.delete(oldestKey);
        cellIndex = oldest.cellIndex;
        evictedKey = oldestKey;
      }
    }

    const entry: AtlasEntry = {
      key,
      cellIndex,
      style,
      badgeText,
      mainText,
    };
    this.entries.set(key, entry);
    return { entry, needsDraw: true, evictedKey };
  }

  peekCell(key: string): number | null {
    return this.entries.get(key)?.cellIndex ?? null;
  }

  clear(): void {
    this.entries.clear();
    this.freeCells = [];
    for (let i = this.capacity - 1; i >= 0; i--) {
      this.freeCells.push(i);
    }
  }
}
