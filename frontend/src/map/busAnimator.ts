import type { Map as MapLibreMap } from "maplibre-gl";
import { APP_CONFIG } from "../config";
import type { MapFilterState } from "../state/storage";
import type { Bus, BusType } from "../types/bus";
import type { Bus3DCustomLayer } from "./bus3dLayer";
import { busMatchesFilter, updateBusLayerData } from "./busLayer";

interface TrackState {
  startLat: number;
  startLon: number;
  targetLat: number;
  targetLon: number;
  startTime: number;
  durationMs: number;
  bus: Bus;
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
  private layer3d: Bus3DCustomLayer | null = null;
  private getFiltersFn: (() => MapFilterState) | null = null;
  private selectedVehicleNo: string | null = null;
  private dotFallbackVehicles: ReadonlySet<string> = new Set();

  constructor(map: MapLibreMap) {
    this.map = map;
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
      if (!prev) {
        this.tracks.set(bus.vehicle_no, {
          startLat: bus.lat,
          startLon: bus.lon,
          targetLat: bus.lat,
          targetLon: bus.lon,
          startTime: nowMs,
          durationMs: interpWindow,
          bus,
        });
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
        prev.bus = bus;
      } else {
        prev.startLat = curLat;
        prev.startLon = curLon;
        prev.targetLat = bus.lat;
        prev.targetLon = bus.lon;
        prev.startTime = nowMs;
        prev.durationMs = interpWindow;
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
      const lat = tr.startLat + (tr.targetLat - tr.startLat) * frac;
      const lon = tr.startLon + (tr.targetLon - tr.startLon) * frac;
      out.push(
        frac < 1 && (lat !== tr.bus.lat || lon !== tr.bus.lon)
          ? { ...tr.bus, lat, lon }
          : tr.bus
      );
    }

    let buses3dInput = out;
    if (this.getFiltersFn) {
      const flt = this.getFiltersFn();
      buses3dInput = out.filter((b) => busMatchesFilter(b, flt));
    }
    this.layer3d?.setBuses(buses3dInput);
    const stats3d = this.layer3d?.getStats();
    updateBusLayerData(this.map, out, {
      is3DActive: Boolean(stats3d?.active),
      dotFallbackVehicles: this.dotFallbackVehicles,
      selectedVehicleNo: this.selectedVehicleNo,
    });
  }

  private ensureLoop(): void {
    if (this.rafId !== null || this.paused) return;
    const step = (ts: number) => {
      this.rafId = null;
      if (this.paused || this.benchActive) return;
      if (ts - this.lastDrawMs >= this.frameIntervalMs) {
        this.lastDrawMs = ts;
        this.drawFrame(ts);
      }
      // Keep animating while any track still has motion remaining
      const now = performance.now();
      let anyMoving = false;
      for (const tr of this.tracks.values()) {
        if (
          now - tr.startTime < tr.durationMs &&
          (tr.startLat !== tr.targetLat || tr.startLon !== tr.targetLon)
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
    const t0 = performance.now();
    await new Promise<void>((resolve) => {
      const tick = (now: number) => {
        for (let i = 0; i < synthetic.length; i++) {
          synthetic[i].lat += (i % 2 === 0 ? 1 : -1) * 0.00001;
          synthetic[i].lon += (i % 3 === 0 ? 1 : -1) * 0.00001;
        }
        this.layer3d?.setBuses(synthetic);
        const s3 = this.layer3d?.getStats();
        updateBusLayerData(this.map, synthetic, {
          is3DActive: Boolean(s3?.active),
          dotFallbackVehicles: this.dotFallbackVehicles,
          selectedVehicleNo: this.selectedVehicleNo,
        });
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
