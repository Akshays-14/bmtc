import type { Map as MapLibreMap } from "maplibre-gl";
import { APP_CONFIG } from "../config";
import type { MapFilterState } from "../state/storage";
import type { Bus, BusType } from "../types/bus";
import type { Bus3DCustomLayer } from "./bus3dLayer";
import { busMatchesFilter, updateBusLayerData } from "./busLayer";
import { evaluateFocusBus, type FocusModeState } from "./focusFilter";

interface TrackState {
  startLat: number;
  startLon: number;
  targetLat: number;
  targetLon: number;
  startTime: number;
  durationMs: number;
  shapeProgress: number;
  bus: Bus;
}

function projectAlongPolylineM(
  coords: [number, number][],
  lat: number,
  lon: number,
): { segIdx: number; t: number; cumDistM: number; totalDistM: number } | null {
  if (coords.length < 2) return null;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  let bestDist2 = Infinity;
  let bestSeg = 0;
  let bestT = 0;
  let bestCum = 0;
  let runCum = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const [lon1, lat1] = coords[i];
    const [lon2, lat2] = coords[i + 1];
    const dx = (lon2 - lon1) * 111320 * cosLat;
    const dy = (lat2 - lat1) * 111320;
    const segLen2 = dx * dx + dy * dy;
    const segLen = Math.sqrt(segLen2);
    const px = (lon - lon1) * 111320 * cosLat;
    const py = (lat - lat1) * 111320;
    const t = segLen2 > 1e-3 ? Math.max(0, Math.min(1, (px * dx + py * dy) / segLen2)) : 0;
    const cx = px - t * dx;
    const cy = py - t * dy;
    const d2 = cx * cx + cy * cy;
    if (d2 < bestDist2) {
      bestDist2 = d2;
      bestSeg = i;
      bestT = t;
      bestCum = runCum + t * segLen;
    }
    runCum += segLen;
  }
  return { segIdx: bestSeg, t: bestT, cumDistM: bestCum, totalDistM: runCum };
}

function samplePolylineAtDist(
  coords: [number, number][],
  targetDistM: number,
): [number, number] | null {
  if (coords.length < 2) return null;
  const cosLat = Math.cos((coords[0][1] * Math.PI) / 180);
  let run = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const [lon1, lat1] = coords[i];
    const [lon2, lat2] = coords[i + 1];
    const segLen = Math.hypot((lon2 - lon1) * 111320 * cosLat, (lat2 - lat1) * 111320);
    if (run + segLen >= targetDistM && segLen > 0) {
      const f = (targetDistM - run) / segLen;
      return [lon1 + (lon2 - lon1) * f, lat1 + (lat2 - lat1) * f];
    }
    run += segLen;
  }
  return coords[coords.length - 1];
}

function approxDistM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * 111320;
  const dLon = (lon2 - lon1) * 111320 * Math.cos((lat1 * Math.PI) / 180);
  return Math.hypot(dLat, dLon);
}

/**
 * Interpolates live bus markers smoothly between 10s updates at ~24 FPS,
 * guarding against GPS jitter (<5 m) and implausible teleports (>600 m).
 */
export class BusAnimator {
  private map: MapLibreMap;
  private tracks = new Map<string, TrackState>();
  private rafId: number | null = null;
  private lastDrawMs = 0;
  private frameIntervalMs = 1000 / APP_CONFIG.animationFps;
  private paused = false;
  private reduceMotion = false;
  private benchActive = false;
  private last2DGeoJsonMs = 0;
  private layer3d: Bus3DCustomLayer | null = null;
  private getFiltersFn: (() => MapFilterState) | null = null;
  private selectedVehicleNo: string | null = null;
  private dotFallbackVehicles: ReadonlySet<string> = new Set();
  private routeShapes = new Map<string, [number, number][]>();
  private fpsSamples: number[] = [];
  private focusMode: FocusModeState = { kind: "none" };

  constructor(map: MapLibreMap) {
    this.map = map;
  }

  setFocusMode(focus: FocusModeState): void {
    this.focusMode = focus;
    this.last2DGeoJsonMs = 0;
    if (this.tracks.size > 0 && !this.benchActive) {
      this.drawFrame(performance.now());
    }
  }

  setRouteShapeCoords(routeId: string, coords: [number, number][]): void {
    if (routeId && coords.length >= 2) {
      this.routeShapes.set(routeId.split("~")[0], coords);
    }
  }

  getPerfMetrics(): { fps: number; drawCalls: number; busesLoaded: number } {
    const avgMs =
      this.fpsSamples.length > 0
        ? this.fpsSamples.reduce((a, b) => a + b, 0) / this.fpsSamples.length
        : 0;
    const stats = this.layer3d?.getStats();
    return {
      fps: avgMs > 0 ? Math.round(1000 / avgMs) : 0,
      drawCalls: stats?.active ? stats.drawCalls : 3,
      busesLoaded: this.tracks.size,
    };
  }

  attach3DLayer(
    layer3d: Bus3DCustomLayer | null,
    getFilters: () => MapFilterState,
  ): void {
    this.layer3d = layer3d;
    this.getFiltersFn = getFilters;
  }

  setSelectedVehicle(vehicleNo: string | null): void {
    this.selectedVehicleNo = vehicleNo;
    this.layer3d?.setSelectedVehicle(vehicleNo);
    if (this.tracks.size > 0) {
      this.drawFrame(performance.now());
    }
  }

  setDotFallbackVehicles(capped: ReadonlySet<string>): void {
    this.dotFallbackVehicles = capped;
    if (this.tracks.size > 0 && !this.benchActive) {
      this.drawFrame(performance.now());
    }
  }

  ingest(buses: Bus[], nowMs = performance.now()): void {
    if (this.benchActive) return;
    const seen = new Set<string>();
    const interpWindow = Math.max(2000, APP_CONFIG.pollIntervalMs * 0.9);

    for (const bus of buses) {
      seen.add(bus.vehicle_no);
      const prev = this.tracks.get(bus.vehicle_no);
      const shape = bus.route_id ? this.routeShapes.get(bus.route_id.split("~")[0]) : undefined;
      const newProj = shape ? projectAlongPolylineM(shape, bus.lat, bus.lon) : null;
      if (!prev) {
        this.tracks.set(bus.vehicle_no, {
          startLat: bus.lat,
          startLon: bus.lon,
          targetLat: bus.lat,
          targetLon: bus.lon,
          startTime: nowMs,
          durationMs: interpWindow,
          shapeProgress: newProj?.cumDistM ?? 0,
          bus,
        });
        continue;
      }

      // Guard against backwards snap along shape (small GPS jitter backwards ignored)
      if (newProj && prev.shapeProgress > 0 && newProj.cumDistM < prev.shapeProgress && prev.shapeProgress - newProj.cumDistM < 80) {
        prev.bus = { ...bus, lat: prev.targetLat, lon: prev.targetLon };
        continue;
      }

      // Current interpolated coordinates become the smooth start for next step
      const elapsed = Math.max(0, nowMs - prev.startTime);
      const tPrev = prev.durationMs > 0 ? Math.min(1, elapsed / prev.durationMs) : 1;
      const curLat = prev.startLat + (prev.targetLat - prev.startLat) * tPrev;
      const curLon = prev.startLon + (prev.targetLon - prev.startLon) * tPrev;

      const jumpM = approxDistM(curLat, curLon, bus.lat, bus.lon);
      if (jumpM < 5) {
        prev.startLat = curLat;
        prev.startLon = curLon;
        prev.targetLat = curLat;
        prev.targetLon = curLon;
        prev.startTime = nowMs;
        prev.bus = { ...bus, lat: curLat, lon: curLon };
      } else if (jumpM > APP_CONFIG.maxClientJumpM) {
        // Snap immediately instead of sweeping diagonally across the city
        prev.startLat = bus.lat;
        prev.startLon = bus.lon;
        prev.targetLat = bus.lat;
        prev.targetLon = bus.lon;
        prev.startTime = nowMs;
        if (newProj) prev.shapeProgress = newProj.cumDistM;
        prev.bus = bus;
      } else {
        prev.startLat = curLat;
        prev.startLon = curLon;
        prev.targetLat = bus.lat;
        prev.targetLon = bus.lon;
        prev.startTime = nowMs;
        prev.durationMs = interpWindow;
        if (newProj) prev.shapeProgress = Math.max(prev.shapeProgress, newProj.cumDistM);
        prev.bus = bus;
      }
    }

    for (const key of this.tracks.keys()) {
      if (!seen.has(key)) {
        this.tracks.delete(key);
      }
    }

    if (this.paused || this.reduceMotion) {
      if (this.reduceMotion && this.tracks.size > 0) {
        for (const tr of this.tracks.values()) {
          tr.startLat = tr.targetLat;
          tr.startLon = tr.targetLon;
        }
      }
      this.drawFrame(nowMs);
    } else {
      this.drawFrame(nowMs);
      this.ensureLoop();
    }
  }

  setReduceMotion(enabled: boolean): void {
    this.reduceMotion = enabled;
    this.layer3d?.setReduceMotion(enabled);
    if (enabled && this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
      this.drawFrame(performance.now());
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.layer3d?.setPaused(paused);
    if (paused) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
    } else if (this.tracks.size > 0) {
      this.drawFrame(performance.now());
      this.ensureLoop();
    }
  }

  private drawFrame(nowMs: number): void {
    if (!this.map.getSource("live-buses")) return;
    const out: Bus[] = [];
    for (const tr of this.tracks.values()) {
      const elapsed = Math.max(0, nowMs - tr.startTime);
      const frac = tr.durationMs > 0 ? Math.min(1, elapsed / tr.durationMs) : 1;
      let lat = tr.startLat + (tr.targetLat - tr.startLat) * frac;
      let lon = tr.startLon + (tr.targetLon - tr.startLon) * frac;

      // Dead-reckoning forward coast between fixes (never backwards, never stale, <= 12s coast)
      const spd = tr.bus.speed ?? 0;
      const drSec = Math.min(12, Math.max(0, (elapsed - tr.durationMs) / 1000));
      if (
        !this.reduceMotion &&
        !tr.bus.stale_fix &&
        tr.bus.in_service !== false &&
        drSec > 0 &&
        spd >= 1.5 &&
        spd <= 25
      ) {
        const advM = spd * drSec;
        const shape = tr.bus.route_id
          ? this.routeShapes.get(tr.bus.route_id.split("~")[0])
          : undefined;
        if (shape && tr.shapeProgress > 0) {
          const pos = samplePolylineAtDist(shape, tr.shapeProgress + advM);
          if (pos) {
            lon = pos[0];
            lat = pos[1];
          }
        } else if (tr.bus.heading !== null && tr.bus.heading !== undefined) {
          const rad = (tr.bus.heading * Math.PI) / 180;
          const cosLat = Math.cos((lat * Math.PI) / 180);
          lat += (Math.cos(rad) * advM) / 111320;
          lon += (Math.sin(rad) * advM) / (111320 * cosLat);
        }
      }

      out.push(
        lat !== tr.bus.lat || lon !== tr.bus.lon
          ? { ...tr.bus, lat, lon }
          : tr.bus
      );
    }

    let buses3dInput = out;
    if (this.getFiltersFn) {
      const flt = this.getFiltersFn();
      buses3dInput = out.filter((b) => busMatchesFilter(b, flt));
    }
    if (this.focusMode.kind !== "none" && !this.focusMode.showAllBuses) {
      const selUpper = this.selectedVehicleNo?.toUpperCase() ?? null;
      buses3dInput = buses3dInput.filter(
        (b) =>
          evaluateFocusBus(b, this.focusMode).focusMatch ||
          (selUpper !== null && b.vehicle_no.toUpperCase() === selUpper),
      );
    }
    this.layer3d?.setBuses(buses3dInput);
    const stats3d = this.layer3d?.getStats();
    const is3d = Boolean(stats3d?.active);
    const throttleMs = is3d || out.length > 800 ? 180 : 0;
    if (nowMs - this.last2DGeoJsonMs >= throttleMs) {
      this.last2DGeoJsonMs = nowMs;
      updateBusLayerData(this.map, out, {
        is3DActive: is3d,
        dotFallbackVehicles: this.dotFallbackVehicles,
        selectedVehicleNo: this.selectedVehicleNo,
        focusMode: this.focusMode,
      });
    }
  }

  private ensureLoop(): void {
    if (this.rafId !== null || this.paused) return;
    const step = (ts: number) => {
      this.rafId = null;
      if (this.paused || this.benchActive) return;
      if (ts - this.lastDrawMs >= this.frameIntervalMs) {
        if (this.lastDrawMs > 0) {
          this.fpsSamples.push(ts - this.lastDrawMs);
          if (this.fpsSamples.length > 30) this.fpsSamples.shift();
        }
        this.lastDrawMs = ts;
        this.drawFrame(ts);
      }
      // Keep animating while interpolating or alive for dead-reckoning (paused on reducedMotion)
      const now = performance.now();
      let anyMoving = false;
      for (const tr of this.tracks.values()) {
        if (
          now - tr.startTime < tr.durationMs + 12000 &&
          (!tr.bus.stale_fix && ((tr.bus.speed ?? 0) >= 1.5 || tr.startLat !== tr.targetLat || tr.startLon !== tr.targetLon))
        ) {
          anyMoving = true;
          break;
        }
      }
      if (anyMoving) {
        this.rafId = requestAnimationFrame(step);
      }
    };
    this.rafId = requestAnimationFrame(step);
  }

  /**
   * Isolated 6,000-bus synthetic fleet animation benchmark (never enabled for normal users).
   */
  async runSyntheticBenchmark(count = 6000, durationMs = 2000): Promise<{
    count: number;
    frames: number;
    avg_fps: number;
    avg_frame_ms: number;
    visible_3d: number;
    private_3d: number;
    original_3d: number;
    capped_dots: number;
    draw_calls: number;
    tris_on_screen: number;
    lod_counts: { lod0: number; lod1: number; lod2: number };
    perf_profile: { avg_geojson_ms: number; avg_3d_set_ms: number; avg_3d_render_ms: number };
    lod: string;
    model_set: string;
    model_kb: number;
    model_tris: number;
    enabled: boolean;
    models_loaded: boolean;
    fallback_reason: string | null;
    zoom: number;
  }> {
    this.benchActive = true;
    this.layer3d?.setBenchMode(true);
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    const types: BusType[] = ["ordinary", "vajra", "vayu_vajra", "ac_volvo", "electric", "feeder"];
    const synthetic: Bus[] = [];
    const cLat = this.map.getCenter().lat || 12.9716;
    const cLon = this.map.getCenter().lng || 77.5946;
    for (let i = 0; i < count; i++) {
      const bt = types[i % types.length];
      // Pack first 500 around active center so 3D cap (400) fills viewport, spread remaining across Bengaluru
      const near = i < 500;
      const lat = near
        ? cLat + (((i * 37) % 40) - 20) * 0.00018
        : 12.84 + ((i * 73) % 1000) * 0.00028;
      const lon = near
        ? cLon + (((i * 53) % 40) - 20) * 0.00018
        : 77.46 + ((i * 137) % 1000) * 0.00028;
      synthetic.push({
        vehicle_no: `SYN${String(i).padStart(4, "0")}`,
        route_no: `500-${i % 20}`,
        route_id: null,
        destination: i % 2 === 0 ? "Silk Board" : "Kempegowda Bus Station",
        lat,
        lon,
        heading: (i * 19) % 360,
        speed: 6.0,
        updated_at: new Date().toISOString(),
        fix_age_seconds: 5,
        stale_fix: false,
        bus_type: bt,
        tags: bt === "vajra" || bt === "vayu_vajra" ? ["ac"] : [],
        in_service: true,
      });
    }

    let frames = 0;
    let totalGeoMs = 0;
    let geoUpdates = 0;
    let totalSet3dMs = 0;
    let lastGeoBenchMs = -1000;
    const t0 = performance.now();
    await new Promise<void>((resolve) => {
      const tick = (now: number) => {
        for (let i = 0; i < synthetic.length; i++) {
          synthetic[i].lat += (i % 2 === 0 ? 1 : -1) * 0.00001;
          synthetic[i].lon += (i % 3 === 0 ? 1 : -1) * 0.00001;
        }
        const s0 = performance.now();
        this.layer3d?.setBuses(synthetic);
        totalSet3dMs += performance.now() - s0;

        // Throttle 2D GeoJSON source re-clustering/symbol-layout while 3D layer renders every frame
        if (now - lastGeoBenchMs >= 200) {
          lastGeoBenchMs = now;
          const g0 = performance.now();
          const s3 = this.layer3d?.getStats();
          updateBusLayerData(this.map, synthetic, {
            is3DActive: Boolean(s3?.active),
            dotFallbackVehicles: this.dotFallbackVehicles,
            selectedVehicleNo: this.selectedVehicleNo,
          });
          totalGeoMs += performance.now() - g0;
          geoUpdates += 1;
        }
        frames++;
        if (now - t0 < durationMs) {
          requestAnimationFrame(tick);
        } else {
          resolve();
        }
      };
      requestAnimationFrame(tick);
    });
    const elapsedMs = performance.now() - t0;
    const stats3d = this.layer3d?.getStats();
    this.layer3d?.setBenchMode(false);
    this.benchActive = false;
    this.last2DGeoJsonMs = 0;
    this.drawFrame(performance.now());
    return {
      count,
      frames,
      avg_fps: Number(((frames * 1000) / Math.max(1, elapsedMs)).toFixed(1)),
      avg_frame_ms: Number((elapsedMs / Math.max(1, frames)).toFixed(2)),
      visible_3d: stats3d?.visible3dCount ?? 0,
      private_3d: stats3d?.privateHighDetailCount ?? 0,
      original_3d: stats3d?.originalInstancedCount ?? 0,
      capped_dots: stats3d?.cappedDotCount ?? 0,
      draw_calls: stats3d?.drawCalls ?? 0,
      tris_on_screen: stats3d?.trianglesOnScreen ?? 0,
      lod_counts: stats3d?.lodCounts ?? { lod0: 0, lod1: 0, lod2: 0 },
      perf_profile: {
        avg_geojson_ms: Number((totalGeoMs / Math.max(1, geoUpdates)).toFixed(2)),
        avg_3d_set_ms: Number((totalSet3dMs / Math.max(1, frames)).toFixed(2)),
        avg_3d_render_ms: Number((stats3d?.avgRenderMs ?? 0).toFixed(2)),
      },
      lod: stats3d?.lod ?? "dots",
      model_set: stats3d?.modelSet ?? "original",
      model_kb: Number(((stats3d?.modelBytes ?? 0) / 1024).toFixed(1)),
      model_tris: stats3d?.modelTriangles ?? 0,
      enabled: stats3d?.enabled ?? false,
      models_loaded: stats3d?.modelsLoaded ?? false,
      fallback_reason: stats3d?.fallbackReason ?? null,
      zoom: Number((this.map.getZoom() ?? 0).toFixed(2)),
    };
  }
}
