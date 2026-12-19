import maplibregl from "maplibre-gl";
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from "maplibre-gl";
import * as THREE from "three";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { getLang } from "../i18n";
import type { Bus } from "../types/bus";
import {
  bearingBetweenDeg,
  formatPlateText,
  getLodLevel,
  normalizeAngleDeg,
  resolveDestinationLabel,
  resolveModelId,
  select3DBusesWithCap,
  shortestAngleDeltaDeg,
  smoothBearingDeg,
  splitBoardSurfaceQuads,
  splitPlateSurfaceQuads,
  type LodLevel,
  type ModelManifest,
  type ModelSetKind,
  type SplitGeometryData,
} from "./bus3dUtils";
import { TextAtlasManager } from "./textAtlas";

export interface Bus3DStats {
  enabled: boolean;
  active: boolean;
  modelSet: ModelSetKind;
  lod: LodLevel;
  modelsLoaded: boolean;
  modelBytes: number;
  modelTriangles: number;
  trianglesOnScreen: number;
  timeToFirst3dMs: number | null;
  visible3dCount: number;
  effectiveBudget: number;
  privateHighDetailCount: number;
  originalInstancedCount: number;
  lodCounts: { lod0: number; lod1: number; lod2: number };
  cappedDotCount: number;
  drawCalls: number;
  fps: number;
  avgFrameMs: number;
  avgRenderMs: number;
  atlasUsedCells: number;
  atlasCapacity: number;
  fallbackReason: string | null;
}

interface InstancedPartWithTris {
  mesh: THREE.InstancedMesh | null;
  tris: number;
  cellAttr?: THREE.InstancedBufferAttribute | null;
}

interface OriginalParts {
  id: string;
  body: THREE.BufferGeometry | null;
  bodyMaterial: THREE.Material | null;
  glass: THREE.BufferGeometry | null;
  glassMaterial: THREE.Material | null;
  wheels: THREE.BufferGeometry | null;
  wheelsMaterial: THREE.Material | null;
  frontSideBoard: THREE.BufferGeometry | null;
  rearBoard: THREE.BufferGeometry | null;
  plate: THREE.BufferGeometry | null;
}

interface ModelInstancedGroup {
  id: string;
  capacity: number;
  body: InstancedPartWithTris;
  glass: InstancedPartWithTris;
  wheels: InstancedPartWithTris;
  frontSideBoard: InstancedPartWithTris;
  rearBoard: InstancedPartWithTris;
  plate: InstancedPartWithTris;
}

interface PrivateLodInstancedGroup {
  id: string;
  lod: 0 | 1 | 2;
  capacity: number;
  opaqueBody: InstancedPartWithTris;
  livery: InstancedPartWithTris;
  glass: InstancedPartWithTris;
  wheels: InstancedPartWithTris;
  interior: InstancedPartWithTris;
  boards: InstancedPartWithTris;
  plates: InstancedPartWithTris;
}

interface PrivateLodManifestEntry {
  id: string;
  lod0File: string;
  lod0Triangles: number;
  lod1File: string;
  lod1Triangles: number;
  lod2File: string;
  lod2Triangles: number;
}

interface PrivateLodManifest {
  version: string;
  models: PrivateLodManifestEntry[];
}

interface BearingState {
  currentBearing: number;
  targetBearing: number;
  lastLat: number;
  lastLon: number;
}

interface CachedCellIndices {
  sig: string;
  board: number;
  rear: number;
  plate: number;
}

const BENGALURU_ANCHOR: [number, number] = [77.5946, 12.9716];
const PRIVATE_LOD0_CAP = 14;
const PRIVATE_LOD0_INTERIOR_CAP = 4;
const PRIVATE_LOD1_CAP = 60;
const PRIVATE_DEFAULT_CAP = 150;
const PRIVATE_INTERIOR_MAX_DIST_M = 75;

function countGeomTris(geom: THREE.BufferGeometry | null): number {
  if (!geom) return 0;
  if (geom.index) return Math.floor(geom.index.count / 3);
  const pos = geom.attributes.position;
  return pos ? Math.floor(pos.count / 3) : 0;
}

function toGeometryFromSplit(split: SplitGeometryData | null): THREE.BufferGeometry | null {
  if (!split || split.positions.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(split.positions, 3));
  geom.setAttribute("normal", new THREE.BufferAttribute(split.normals, 3));
  geom.setAttribute("uv", new THREE.BufferAttribute(split.uvs, 2));
  geom.setIndex(new THREE.BufferAttribute(split.indices, 1));
  return geom;
}

function ensureIndexedWithAttrs(
  src: THREE.BufferGeometry,
  opts: {
    bakeColor?: THREE.Color | null;
    keepUv?: boolean;
    flipUvY?: boolean;
  },
): THREE.BufferGeometry {
  const g = src.clone();
  if (!g.index) {
    const vc = g.attributes.position.count;
    const indices = new Uint32Array(vc);
    for (let i = 0; i < vc; i++) indices[i] = i;
    g.setIndex(new THREE.BufferAttribute(indices, 1));
  }
  if (!g.attributes.normal) {
    g.computeVertexNormals();
  }
  const vc = g.attributes.position.count;
  if (opts.keepUv) {
    if (!g.attributes.uv) {
      g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(vc * 2), 2));
    } else if (opts.flipUvY) {
      const uvAttr = g.attributes.uv as THREE.BufferAttribute;
      const arr = new Float32Array(vc * 2);
      for (let i = 0; i < vc; i++) {
        arr[i * 2] = uvAttr.getX(i);
        arr[i * 2 + 1] = 1.0 - uvAttr.getY(i);
      }
      g.setAttribute("uv", new THREE.BufferAttribute(arr, 2));
    }
  }
  if (opts.bakeColor) {
    const col = opts.bakeColor;
    const colors = new Float32Array(vc * 3);
    for (let i = 0; i < vc; i++) {
      colors[i * 3] = col.r;
      colors[i * 3 + 1] = col.g;
      colors[i * 3 + 2] = col.b;
    }
    g.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  }
  for (const key of Object.keys(g.attributes)) {
    const allow =
      key === "position" ||
      key === "normal" ||
      (opts.keepUv && key === "uv") ||
      (Boolean(opts.bakeColor) && key === "color");
    if (!allow) g.deleteAttribute(key);
  }
  return g;
}

function mergePreparedGeoms(parts: THREE.BufferGeometry[]): THREE.BufferGeometry | null {
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  const merged = mergeGeometries(parts, false);
  parts.forEach((p) => p.dispose());
  return merged ?? null;
}

function bakeAndMergeOriginalMeshes(
  root: THREE.Object3D,
  meshNames: string[],
  materialOpts: { transparent?: boolean; opacity?: number; roughness?: number; metalness?: number } = {},
): { geometry: THREE.BufferGeometry; material: THREE.Material } | null {
  const nameSet = new Set(meshNames);
  const parts: THREE.BufferGeometry[] = [];
  let pickedMat: THREE.Material | null = null;
  root.updateMatrixWorld(true);

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const hit = nameSet.has(mesh.name) || (obj.parent ? nameSet.has(obj.parent.name) : false);
    if (!hit) return;

    const rawMat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as
      | THREE.MeshStandardMaterial
      | undefined;
    if (!pickedMat && rawMat) pickedMat = rawMat;

    const g0 = mesh.geometry.clone();
    g0.applyMatrix4(mesh.matrixWorld);
    const col = rawMat?.color ?? new THREE.Color(0.8, 0.8, 0.8);
    const g = ensureIndexedWithAttrs(g0, { bakeColor: col, keepUv: false });
    g0.dispose();
    parts.push(g);
  });

  const merged = mergePreparedGeoms(parts);
  if (!merged) return null;

  const isGlass = Boolean(materialOpts.transparent);
  const srcStd = pickedMat as THREE.MeshStandardMaterial | null;
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    vertexColors: true,
    roughness: materialOpts.roughness ?? srcStd?.roughness ?? (isGlass ? 0.14 : 0.45),
    metalness: materialOpts.metalness ?? srcStd?.metalness ?? (isGlass ? 0.2 : 0.08),
    transparent: isGlass || Boolean(srcStd?.transparent),
    opacity: materialOpts.opacity ?? srcStd?.opacity ?? 1.0,
    depthWrite: !isGlass,
    depthTest: true,
    side: THREE.DoubleSide,
  });

  return { geometry: merged, material: mat };
}

function extractRawSurfaceGeometry(
  root: THREE.Object3D,
  meshName: string,
): THREE.BufferGeometry | null {
  const parts: THREE.BufferGeometry[] = [];
  root.updateMatrixWorld(true);
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    if (mesh.name !== meshName && obj.parent?.name !== meshName) return;
    const g0 = mesh.geometry.clone();
    g0.applyMatrix4(mesh.matrixWorld);
    const g = ensureIndexedWithAttrs(g0, { bakeColor: null, keepUv: true });
    g0.dispose();
    parts.push(g);
  });
  return mergePreparedGeoms(parts);
}

function createInstanced(
  geom: THREE.BufferGeometry | null,
  mat: THREE.Material | null,
  capacity: number,
  withCellAttr = false,
): InstancedPartWithTris {
  if (!geom || !mat || capacity <= 0) return { mesh: null, tris: 0, cellAttr: null };
  let cellAttr: THREE.InstancedBufferAttribute | null = null;
  const cloned = geom.clone();
  if (withCellAttr) {
    const arr = new Float32Array(capacity).fill(-1);
    cellAttr = new THREE.InstancedBufferAttribute(arr, 1);
    cellAttr.setUsage(THREE.DynamicDrawUsage);
    cloned.setAttribute("aCellIndex", cellAttr);
  }
  const mesh = new THREE.InstancedMesh(cloned, mat, capacity);
  mesh.count = 0;
  mesh.frustumCulled = false;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  return { mesh, tris: countGeomTris(cloned), cellAttr };
}

export interface Bus3DLayerOptions {
  modelSet?: ModelSetKind;
  maxBuses?: number;
  manifestUrl?: string;
  privateLodManifestUrl?: string;
  fallbackManifestUrl?: string;
  dracoDecoderPath?: string;
  onCappedDotsChanged?: (cappedVehicles: Set<string>) => void;
  onFallback?: (reason: "webgl2_unavailable" | "models_failed" | "low_fps") => void;
  onFirstRenderTelemetry?: (info: { modelBytes: number; loadMs: number }) => void;
}

export class Bus3DCustomLayer implements CustomLayerInterface {
  readonly id = "live-buses-3d";
  readonly type = "custom" as const;
  readonly renderingMode = "3d" as const;

  private map: MapLibreMap | null = null;
  private renderer: THREE.WebGLRenderer | null = null;
  private scene = new THREE.Scene();
  private camera = new THREE.Camera();
  private atlas: TextAtlasManager | null = null;
  private atlasMat: THREE.MeshBasicMaterial | null = null;
  private dracoLoader: DRACOLoader | null = null;

  private modelSet: ModelSetKind;
  private manifestUrl: string;
  private privateLodManifestUrl: string;
  private dracoDecoderPath: string;
  private maxBuses: number;
  private effectiveBudget: number;
  private onCappedDotsChanged?: (cappedVehicles: Set<string>) => void;
  private onFallback?: (reason: "webgl2_unavailable" | "models_failed" | "low_fps") => void;
  private onFirstRenderTelemetry?: (info: { modelBytes: number; loadMs: number }) => void;

  private enabled = true;
  private reduceMotion = false;
  private paused = false;
  private selectedVehicleNo: string | null = null;
  private benchMode = false;

  private buses: Bus[] = [];
  private bearingStates = new Map<string, BearingState>();
  private cellCache = new Map<string, CachedCellIndices>();
  private modelGroups = new Map<string, ModelInstancedGroup>();
  private privateLodGroups = new Map<string, [PrivateLodInstancedGroup | null, PrivateLodInstancedGroup | null, PrivateLodInstancedGroup | null]>();
  private availableOriginalIds = new Set<string>();
  private availablePrivateIds = new Set<string>();

  private sharedGeometries: THREE.BufferGeometry[] = [];
  private sharedMaterials: THREE.Material[] = [];

  private ringMesh: THREE.InstancedMesh | null = null;
  private ringGeom: THREE.BufferGeometry | null = null;
  private ringMat: THREE.Material | null = null;

  private loadState: "idle" | "loading" | "ready" | "failed" = "idle";
  private firstZoom15AtMs: number | null = null;
  private timeToFirst3dMs: number | null = null;
  private totalModelBytes = 0;
  private totalModelTriangles = 0;
  private lastTrianglesOnScreen = 0;
  private lastLodCounts = { lod0: 0, lod1: 0, lod2: 0 };
  private fallbackReason: string | null = null;

  private winFrames = 0;
  private winStartMs = 0;
  private winRenderMsSum = 0;
  private lowFpsStreak = 0;
  private highFpsStreak = 0;
  private lastFps = 60;
  private lastAvgFrameMs = 16.7;
  private lastAvgRenderMs = 0;
  private lastDrawCalls = 0;
  private lastVisible3d = 0;
  private lastPrivateCount = 0;
  private lastOriginalCount = 0;
  private lastCappedCount = 0;
  private lastLod: LodLevel = "dots";
  private lastCappedSetKey = "";
  private lastFilterCenterKey = "";
  private instancesDirty = true;
  private cachedBuses3d: Bus[] = [];
  private anchorMerc = maplibregl.MercatorCoordinate.fromLngLat(BENGALURU_ANCHOR, 0);
  private readonly anchorMeterScale = this.anchorMerc.meterInMercatorCoordinateUnits();

  private readonly tmpMat4 = new THREE.Matrix4();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, "ZYX");
  private readonly tmpScale = new THREE.Vector3(1, 1, 1);
  private readonly tmpProj = new THREE.Matrix4();
  private readonly tmpOrigin = new THREE.Matrix4();

  constructor(opts: Bus3DLayerOptions = {}) {
    this.modelSet = opts.modelSet ?? "original";
    const defaultCap = this.modelSet === "private" ? PRIVATE_DEFAULT_CAP : 400;
    this.maxBuses = opts.maxBuses ?? defaultCap;
    if (this.modelSet === "private" && this.maxBuses > 220) {
      this.maxBuses = PRIVATE_DEFAULT_CAP;
    }
    this.effectiveBudget = this.maxBuses;
    this.manifestUrl =
      opts.manifestUrl ??
      (this.modelSet === "private"
        ? "/assets/models-private/models.json"
        : "/assets/models-original/models.json");
    this.privateLodManifestUrl =
      opts.privateLodManifestUrl ?? "/assets/models-private-lod/models.json";
    this.dracoDecoderPath = opts.dracoDecoderPath ?? "/assets/draco/";
    this.onCappedDotsChanged = opts.onCappedDotsChanged;
    this.onFallback = opts.onFallback;
    this.onFirstRenderTelemetry = opts.onFirstRenderTelemetry;
  }

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    if (
      typeof WebGL2RenderingContext === "undefined" ||
      !(gl instanceof WebGL2RenderingContext)
    ) {
      this.enabled = false;
      this.fallbackReason = "webgl2_unavailable";
      this.onFallback?.("webgl2_unavailable");
      return;
    }

    this.renderer = new THREE.WebGLRenderer({
      canvas: map.getCanvas(),
      context: gl,
      antialias: true,
    });
    this.renderer.autoClear = false;
    this.renderer.shadowMap.enabled = false;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.24;

    const amb = new THREE.AmbientLight(0xffffff, 0.72);
    const hemi = new THREE.HemisphereLight(0xf8fafc, 0x94a3b8, 1.35);
    hemi.position.set(0, 0, 1);
    const keyDir = new THREE.DirectionalLight(0xfffbeb, 1.45);
    keyDir.position.set(22, -28, 48);
    const fillDir = new THREE.DirectionalLight(0xe0f2fe, 0.55);
    fillDir.position.set(-20, 24, 28);
    this.scene.add(amb, hemi, keyDir, fillDir);

    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048;
    this.atlas = new TextAtlasManager(Number(maxTex));
    this.atlasMat = this.atlas.createInstancedAtlasMaterial();

    this.ringGeom = new THREE.RingGeometry(5.9, 7.9, 32);
    this.ringMat = new THREE.MeshBasicMaterial({
      color: 0xf97316,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
    });
    this.ringMesh = new THREE.InstancedMesh(this.ringGeom, this.ringMat, 1);
    this.ringMesh.count = 0;
    this.ringMesh.frustumCulled = false;
    this.scene.add(this.ringMesh);
  }

  onRemove(): void {
    this.dispose();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.lowFpsStreak = 0;
    this.highFpsStreak = 0;
    this.effectiveBudget = this.maxBuses;
    this.winFrames = 0;
    this.winStartMs = 0;
    this.winRenderMsSum = 0;
    this.instancesDirty = true;
    if (!enabled) {
      this.hideAll3dMeshes();
      this.emitCappedSet(new Set());
    }
    this.map?.triggerRepaint();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setReduceMotion(val: boolean): void {
    this.reduceMotion = val;
    if (val) {
      for (const bs of this.bearingStates.values()) {
        bs.currentBearing = bs.targetBearing;
      }
      this.instancesDirty = true;
    }
  }

  setPaused(val: boolean): void {
    this.paused = val;
    this.winFrames = 0;
    this.winStartMs = 0;
    this.winRenderMsSum = 0;
  }

  setBenchMode(val: boolean): void {
    this.benchMode = val;
    this.lowFpsStreak = 0;
    this.highFpsStreak = 0;
    this.effectiveBudget = this.maxBuses;
    this.instancesDirty = true;
  }

  setSelectedVehicle(vehicleNo: string | null): void {
    this.selectedVehicleNo = vehicleNo;
    this.instancesDirty = true;
    this.map?.triggerRepaint();
  }

  setBuses(buses: Bus[]): void {
    this.buses = buses;
    const seen = new Set<string>();
    for (const bus of buses) {
      seen.add(bus.vehicle_no);
      const prev = this.bearingStates.get(bus.vehicle_no);
      if (!prev) {
        const initB =
          bus.heading !== null && bus.heading !== undefined
            ? normalizeAngleDeg(bus.heading)
            : 0;
        this.bearingStates.set(bus.vehicle_no, {
          currentBearing: initB,
          targetBearing: initB,
          lastLat: bus.lat,
          lastLon: bus.lon,
        });
      } else {
        let nextTarget = prev.targetBearing;
        if (bus.heading !== null && bus.heading !== undefined) {
          nextTarget = normalizeAngleDeg(bus.heading);
        } else {
          const dLat = (bus.lat - prev.lastLat) * 111320;
          const dLon = (bus.lon - prev.lastLon) * 111320 * Math.cos((bus.lat * Math.PI) / 180);
          if (Math.hypot(dLat, dLon) >= 6) {
            nextTarget = bearingBetweenDeg(prev.lastLat, prev.lastLon, bus.lat, bus.lon);
            prev.lastLat = bus.lat;
            prev.lastLon = bus.lon;
          }
        }
        prev.targetBearing = nextTarget;
        if (this.reduceMotion) {
          prev.currentBearing = nextTarget;
        }
      }
    }
    for (const k of this.bearingStates.keys()) {
      if (!seen.has(k)) {
        this.bearingStates.delete(k);
        this.cellCache.delete(k);
      }
    }
    this.instancesDirty = true;
    this.map?.triggerRepaint();
  }

  getStats(): Bus3DStats {
    const zoom = this.map?.getZoom() ?? 12;
    const lod = this.enabled ? getLodLevel(zoom) : "dots";
    return {
      enabled: this.enabled,
      active: this.enabled && lod !== "dots" && this.loadState === "ready",
      modelSet: this.modelSet,
      lod,
      modelsLoaded: this.loadState === "ready",
      modelBytes: this.totalModelBytes,
      modelTriangles: this.totalModelTriangles,
      trianglesOnScreen: this.lastTrianglesOnScreen,
      timeToFirst3dMs: this.timeToFirst3dMs,
      visible3dCount: this.lastVisible3d,
      effectiveBudget: this.effectiveBudget,
      privateHighDetailCount: this.lastPrivateCount,
      originalInstancedCount: this.lastOriginalCount,
      lodCounts: { ...this.lastLodCounts },
      cappedDotCount: this.lastCappedCount,
      drawCalls: this.lastDrawCalls,
      fps: Number(this.lastFps.toFixed(1)),
      avgFrameMs: Number(this.lastAvgFrameMs.toFixed(2)),
      avgRenderMs: Number(this.lastAvgRenderMs.toFixed(2)),
      atlasUsedCells: this.atlas?.cache.size ?? 0,
      atlasCapacity: this.atlas?.cache.capacity ?? 0,
      fallbackReason: this.fallbackReason,
    };
  }

  private hideAll3dMeshes(): void {
    for (const grp of this.modelGroups.values()) {
      for (const p of [
        grp.body,
        grp.glass,
        grp.wheels,
        grp.frontSideBoard,
        grp.rearBoard,
        grp.plate,
      ]) {
        if (p.mesh) {
          p.mesh.count = 0;
          p.mesh.visible = false;
        }
      }
    }
    for (const tuple of this.privateLodGroups.values()) {
      for (const grp of tuple) {
        if (!grp) continue;
        for (const p of [
          grp.opaqueBody,
          grp.livery,
          grp.glass,
          grp.wheels,
          grp.interior,
          grp.boards,
          grp.plates,
        ]) {
          if (p.mesh) {
            p.mesh.count = 0;
            p.mesh.visible = false;
          }
        }
      }
    }
    if (this.ringMesh) {
      this.ringMesh.count = 0;
      this.ringMesh.visible = false;
    }
    this.lastVisible3d = 0;
    this.lastPrivateCount = 0;
    this.lastOriginalCount = 0;
    this.lastTrianglesOnScreen = 0;
    this.lastLodCounts = { lod0: 0, lod1: 0, lod2: 0 };
    this.lastDrawCalls = 0;
  }

  private emitCappedSet(capped: Set<string>): void {
    const key = Array.from(capped).sort().join(",");
    if (key === this.lastCappedSetKey) return;
    this.lastCappedSetKey = key;
    this.onCappedDotsChanged?.(capped);
  }

  private ensureModelsLoaded(): void {
    if (this.loadState !== "idle") return;
    this.loadState = "loading";
    if (this.firstZoom15AtMs === null) {
      this.firstZoom15AtMs = performance.now();
    }
    void this.loadModelsAsync();
  }

  private async loadOriginalSet(loader: GLTFLoader, origUrl: string): Promise<number> {
    const resp = await fetch(origUrl);
    if (!resp.ok) throw new Error(`Manifest ${origUrl} HTTP ${resp.status}`);
    const manifest = (await resp.json()) as ModelManifest;
    const baseDir = origUrl.replace(/[^/]+$/, "");
    let bytes = 0;
    let trisSum = 0;

    const loadedParts: OriginalParts[] = [];
    for (const entry of manifest.models) {
      const url = `${baseDir}${entry.file}?v=${encodeURIComponent(manifest.version || "orig1")}`;
      const mResp = await fetch(url);
      if (!mResp.ok) throw new Error(`Original model ${entry.file} HTTP ${mResp.status}`);
      const buf = await mResp.arrayBuffer();
      bytes += buf.byteLength;
      const gltf = await loader.parseAsync(buf, baseDir);

      const bodyPart = bakeAndMergeOriginalMeshes(gltf.scene, [
        "body_main",
        "body_stripe",
        "roof",
        "trim",
        "lights_front",
        "lights_rear",
      ]);
      const glassPart = bakeAndMergeOriginalMeshes(gltf.scene, ["glass"], {
        transparent: true,
        opacity: 0.72,
        roughness: 0.14,
      });
      const wheelsPart = bakeAndMergeOriginalMeshes(gltf.scene, ["wheels", "wheel_hubs"], {
        roughness: 0.85,
      });

      let frontSideBoard: THREE.BufferGeometry | null = null;
      let rearBoard: THREE.BufferGeometry | null = null;
      let plate: THREE.BufferGeometry | null = null;

      const rawBoard = extractRawSurfaceGeometry(gltf.scene, "board_surface");
      if (rawBoard) {
        const splitB = splitBoardSurfaceQuads({
          positions: rawBoard.attributes.position.array,
          normals: rawBoard.attributes.normal?.array,
          uvs: rawBoard.attributes.uv?.array,
          indices: rawBoard.index?.array ?? null,
        });
        const frontG = toGeometryFromSplit(splitB.front);
        const sideG = toGeometryFromSplit(splitB.side);
        if (frontG && sideG) {
          frontSideBoard = mergeGeometries([frontG, sideG], false);
          frontG.dispose();
          sideG.dispose();
        } else {
          frontSideBoard = frontG ?? sideG;
        }
        rearBoard = toGeometryFromSplit(splitB.rear);
        rawBoard.dispose();
      }

      const rawPlate = extractRawSurfaceGeometry(gltf.scene, "plate_surface");
      if (rawPlate) {
        const splitP = splitPlateSurfaceQuads({
          positions: rawPlate.attributes.position.array,
          normals: rawPlate.attributes.normal?.array,
          uvs: rawPlate.attributes.uv?.array,
          indices: rawPlate.index?.array ?? null,
        });
        const pf = toGeometryFromSplit(splitP.front);
        const pr = toGeometryFromSplit(splitP.rear);
        if (pf && pr) {
          plate = mergeGeometries([pf, pr], false);
          pf.dispose();
          pr.dispose();
        } else {
          plate = pf ?? pr;
        }
        rawPlate.dispose();
      }

      trisSum += Number((entry as unknown as { triangles?: number }).triangles || 0);
      if (bodyPart) this.sharedMaterials.push(bodyPart.material);
      if (glassPart) this.sharedMaterials.push(glassPart.material);
      if (wheelsPart) this.sharedMaterials.push(wheelsPart.material);
      for (const g of [
        bodyPart?.geometry,
        glassPart?.geometry,
        wheelsPart?.geometry,
        frontSideBoard,
        rearBoard,
        plate,
      ]) {
        if (g) this.sharedGeometries.push(g);
      }

      loadedParts.push({
        id: entry.id,
        body: bodyPart?.geometry ?? null,
        bodyMaterial: bodyPart?.material ?? null,
        glass: glassPart?.geometry ?? null,
        glassMaterial: glassPart?.material ?? null,
        wheels: wheelsPart?.geometry ?? null,
        wheelsMaterial: wheelsPart?.material ?? null,
        frontSideBoard,
        rearBoard,
        plate,
      });
    }

    if (!this.map) return bytes;
    const cap = this.maxBuses;
    for (const mp of loadedParts) {
      const group: ModelInstancedGroup = {
        id: mp.id,
        capacity: cap,
        body: createInstanced(mp.body, mp.bodyMaterial, cap, false),
        glass: createInstanced(mp.glass, mp.glassMaterial, cap, false),
        wheels: createInstanced(mp.wheels, mp.wheelsMaterial, cap, false),
        frontSideBoard: createInstanced(mp.frontSideBoard, this.atlasMat, cap, true),
        rearBoard: createInstanced(mp.rearBoard, this.atlasMat, cap, true),
        plate: createInstanced(mp.plate, this.atlasMat, cap, true),
      };
      for (const p of [
        group.body,
        group.glass,
        group.wheels,
        group.frontSideBoard,
        group.rearBoard,
        group.plate,
      ]) {
        if (p.mesh) {
          p.mesh.visible = false;
          this.scene.add(p.mesh);
        }
      }
      this.modelGroups.set(mp.id, group);
      this.availableOriginalIds.add(mp.id);
    }

    this.totalModelTriangles = trisSum;
    return bytes;
  }

  private buildPrivateLodGroup(
    gltfScene: THREE.Object3D,
    modelId: string,
    lod: 0 | 1 | 2,
    capacity: number,
  ): PrivateLodInstancedGroup {
    gltfScene.updateMatrixWorld(true);

    const opaqueGeoms: THREE.BufferGeometry[] = [];
    const wheelGeoms: THREE.BufferGeometry[] = [];
    const glassGeoms: THREE.BufferGeometry[] = [];
    const interiorGeoms: THREE.BufferGeometry[] = [];
    const liveryGeoms: THREE.BufferGeometry[] = [];
    const boardGeoms: THREE.BufferGeometry[] = [];
    const plateGeoms: THREE.BufferGeometry[] = [];
    let liveryMat: THREE.MeshStandardMaterial | null = null;

    gltfScene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const rawMat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as
        | THREE.MeshStandardMaterial
        | undefined;
      const mName = (rawMat?.name || "").toLowerCase();
      const meshName = (mesh.name || obj.parent?.name || "").toLowerCase();

      const gBase = mesh.geometry.clone();
      gBase.applyMatrix4(mesh.matrixWorld);
      // Private GLBs face +X; rotate -90 deg around Y at load time so nose faces +Z
      gBase.rotateY(-Math.PI / 2);

      const isPlate = mName.endsWith("_plate") && mName !== "aluminium_plate";
      const isBoard =
        mName.endsWith("_board") || mName.endsWith("_sideled") || mName.endsWith("_boardin");
      const isInterior = meshName.includes("interior");
      const isWheel = meshName.includes("wheel");
      const isGlass = meshName.includes("glass") || mName.includes("glass");

      if (isBoard) {
        if (lod === 0) {
          boardGeoms.push(ensureIndexedWithAttrs(gBase, { keepUv: true, flipUvY: true }));
        }
      } else if (isPlate) {
        if (lod === 0) {
          plateGeoms.push(ensureIndexedWithAttrs(gBase, { keepUv: true, flipUvY: true }));
        }
      } else if (isInterior) {
        if (lod === 0) {
          const col = rawMat?.color ?? new THREE.Color(0.35, 0.38, 0.42);
          interiorGeoms.push(ensureIndexedWithAttrs(gBase, { bakeColor: col, keepUv: false }));
        }
      } else if (isGlass) {
        if (lod <= 1) {
          const col = rawMat?.color ?? new THREE.Color(0.14, 0.18, 0.24);
          glassGeoms.push(ensureIndexedWithAttrs(gBase, { bakeColor: col, keepUv: false }));
        }
      } else if (isWheel) {
        if (lod <= 1) {
          const col = rawMat?.color ?? new THREE.Color(0.12, 0.12, 0.14);
          wheelGeoms.push(ensureIndexedWithAttrs(gBase, { bakeColor: col, keepUv: false }));
        }
      } else if (rawMat?.map) {
        if (!liveryMat) {
          liveryMat = rawMat.clone();
          liveryMat.side = THREE.DoubleSide;
          liveryMat.color.setHex(0xffffff);
          liveryMat.metalness = 0.06;
          liveryMat.roughness = 0.44;
          if (liveryMat.map) {
            liveryMat.map.colorSpace = THREE.SRGBColorSpace;
            liveryMat.map.needsUpdate = true;
          }
          this.sharedMaterials.push(liveryMat);
        }
        liveryGeoms.push(ensureIndexedWithAttrs(gBase, { keepUv: true, flipUvY: false }));
      } else {
        const col = rawMat?.color ?? new THREE.Color(0.7, 0.72, 0.76);
        opaqueGeoms.push(ensureIndexedWithAttrs(gBase, { bakeColor: col, keepUv: false }));
      }
      gBase.dispose();
    });

    const mergedOpaque = mergePreparedGeoms(opaqueGeoms);
    const mergedWheels = mergePreparedGeoms(wheelGeoms);
    const mergedGlass = mergePreparedGeoms(glassGeoms);
    const mergedInterior = mergePreparedGeoms(interiorGeoms);
    const mergedLivery = mergePreparedGeoms(liveryGeoms);
    const mergedBoards = mergePreparedGeoms(boardGeoms);
    const mergedPlates = mergePreparedGeoms(plateGeoms);

    for (const g of [
      mergedOpaque,
      mergedWheels,
      mergedGlass,
      mergedInterior,
      mergedLivery,
      mergedBoards,
      mergedPlates,
    ]) {
      if (g) this.sharedGeometries.push(g);
    }

    const opaqueMat = mergedOpaque
      ? new THREE.MeshStandardMaterial({
          color: 0xffffff,
          vertexColors: true,
          roughness: 0.46,
          metalness: 0.06,
          side: THREE.DoubleSide,
        })
      : null;
    const wheelsMat = mergedWheels
      ? new THREE.MeshStandardMaterial({
          color: 0xffffff,
          vertexColors: true,
          roughness: 0.85,
          metalness: 0.08,
          side: THREE.DoubleSide,
        })
      : null;
    const glassMat = mergedGlass
      ? new THREE.MeshStandardMaterial({
          color: 0xffffff,
          vertexColors: true,
          roughness: 0.14,
          metalness: 0.25,
          transparent: true,
          opacity: 0.72,
          depthWrite: false,
          side: THREE.DoubleSide,
        })
      : null;
    const interiorMat = mergedInterior
      ? new THREE.MeshStandardMaterial({
          color: 0xffffff,
          vertexColors: true,
          roughness: 0.78,
          metalness: 0.04,
          side: THREE.DoubleSide,
        })
      : null;

    for (const m of [opaqueMat, wheelsMat, glassMat, interiorMat]) {
      if (m) this.sharedMaterials.push(m);
    }

    const grp: PrivateLodInstancedGroup = {
      id: modelId,
      lod,
      capacity,
      opaqueBody: createInstanced(mergedOpaque, opaqueMat, capacity, false),
      livery: createInstanced(mergedLivery, liveryMat, capacity, false),
      glass: createInstanced(mergedGlass, glassMat, capacity, false),
      wheels: createInstanced(mergedWheels, wheelsMat, capacity, false),
      interior: createInstanced(
        mergedInterior,
        interiorMat,
        lod === 0 ? Math.min(capacity, PRIVATE_LOD0_INTERIOR_CAP) : 0,
        false,
      ),
      boards: createInstanced(mergedBoards, this.atlasMat, lod === 0 ? capacity : 0, lod === 0),
      plates: createInstanced(mergedPlates, this.atlasMat, lod === 0 ? capacity : 0, lod === 0),
    };

    for (const p of [
      grp.opaqueBody,
      grp.livery,
      grp.glass,
      grp.wheels,
      grp.interior,
      grp.boards,
      grp.plates,
    ]) {
      if (p.mesh) {
        p.mesh.visible = false;
        this.scene.add(p.mesh);
      }
    }
    return grp;
  }

  private async loadPrivateSet(loader: GLTFLoader, privUrl: string): Promise<number> {
    const [resp, lodResp] = await Promise.all([
      fetch(privUrl),
      fetch(this.privateLodManifestUrl).catch(() => null),
    ]);
    if (!resp.ok) throw new Error(`Private manifest ${privUrl} HTTP ${resp.status}`);
    const manifest = (await resp.json()) as ModelManifest;
    const lodManifest: PrivateLodManifest | null =
      lodResp && lodResp.ok ? ((await lodResp.json()) as PrivateLodManifest) : null;
    const lodById = new Map<string, PrivateLodManifestEntry>();
    if (lodManifest) {
      for (const e of lodManifest.models) lodById.set(e.id, e);
    }

    const baseDir = privUrl.replace(/[^/]+$/, "");
    const lodBaseDir = this.privateLodManifestUrl.replace(/[^/]+$/, "");
    let bytes = 0;
    let trisSum = 0;

    const lod2MaxCap = Math.max(24, this.maxBuses - PRIVATE_LOD0_CAP - PRIVATE_LOD1_CAP + 20);

    for (const entry of manifest.models) {
      const lodMeta = lodById.get(entry.id);
      const url0 = `${baseDir}${entry.file}?v=${encodeURIComponent(manifest.version || "priv1")}`;
      const fetches: Promise<ArrayBuffer | null>[] = [
        fetch(url0).then(async (r) => {
          if (!r.ok) throw new Error(`Private model ${entry.file} HTTP ${r.status}`);
          return r.arrayBuffer();
        }),
        lodMeta?.lod1File
          ? fetch(`${lodBaseDir}${lodMeta.lod1File}`).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null)
          : Promise.resolve(null),
        lodMeta?.lod2File
          ? fetch(`${lodBaseDir}${lodMeta.lod2File}`).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null)
          : Promise.resolve(null),
      ];

      const [buf0, buf1, buf2] = await Promise.all(fetches);
      if (!buf0) continue;
      bytes += buf0.byteLength;
      if (buf1) bytes += buf1.byteLength;
      if (buf2) bytes += buf2.byteLength;

      const gltf0 = await loader.parseAsync(buf0, baseDir);
      const g0 = this.buildPrivateLodGroup(gltf0.scene, entry.id, 0, PRIVATE_LOD0_CAP);
      trisSum +=
        g0.opaqueBody.tris +
        g0.livery.tris +
        g0.glass.tris +
        g0.wheels.tris +
        g0.interior.tris +
        g0.boards.tris +
        g0.plates.tris;

      let g1: PrivateLodInstancedGroup | null = null;
      if (buf1) {
        const gltf1 = await loader.parseAsync(buf1, lodBaseDir);
        g1 = this.buildPrivateLodGroup(gltf1.scene, entry.id, 1, PRIVATE_LOD1_CAP);
      }

      let g2: PrivateLodInstancedGroup | null = null;
      if (buf2) {
        const gltf2 = await loader.parseAsync(buf2, lodBaseDir);
        g2 = this.buildPrivateLodGroup(gltf2.scene, entry.id, 2, lod2MaxCap);
      }

      this.privateLodGroups.set(entry.id, [g0, g1, g2]);
      this.availablePrivateIds.add(entry.id);
    }

    this.totalModelTriangles = trisSum;
    return bytes;
  }

  private async loadModelsAsync(): Promise<void> {
    try {
      const draco = new DRACOLoader();
      draco.setDecoderPath(this.dracoDecoderPath);
      this.dracoLoader = draco;

      const loader = new GLTFLoader();
      loader.setDRACOLoader(draco);

      const bytes =
        this.modelSet === "private"
          ? await this.loadPrivateSet(loader, this.manifestUrl)
          : await this.loadOriginalSet(loader, this.manifestUrl);

      if (!this.map) return;
      this.totalModelBytes = bytes;
      this.loadState = "ready";
      this.instancesDirty = true;
      this.map.triggerRepaint();
    } catch (err) {
      this.loadState = "failed";
      this.enabled = false;
      this.fallbackReason = err instanceof Error ? err.message : "models_failed";
      console.warn("[3D] models_failed:", this.fallbackReason, err);
      this.hideAll3dMeshes();
      this.emitCappedSet(new Set());
      this.onFallback?.("models_failed");
    }
  }

  private resolveCachedCells(
    bus: Bus,
    lang: "en" | "kn",
    needBoards: boolean,
    needPlates: boolean,
  ): CachedCellIndices {
    const routeTxt = bus.route_no || "BMTC";
    const destTxt = resolveDestinationLabel(bus, lang);
    const sig = `${lang}|${routeTxt}|${destTxt}|${needBoards ? 1 : 0}|${needPlates ? 1 : 0}`;
    const cached = this.cellCache.get(bus.vehicle_no);
    if (cached && cached.sig === sig) return cached;

    const board = needBoards && this.atlas ? this.atlas.getCell("board", routeTxt, destTxt, lang) : -1;
    const rear = needBoards && this.atlas ? this.atlas.getCell("rear", routeTxt, destTxt, lang) : -1;
    const plate =
      needPlates && this.atlas
        ? this.atlas.getCell("plate", "IND", formatPlateText(bus.vehicle_no), "en")
        : -1;
    const entry = { sig, board, rear, plate };
    this.cellCache.set(bus.vehicle_no, entry);
    return entry;
  }

  render(_gl: WebGLRenderingContext, args: CustomRenderMethodInput): void {
    if (!this.map || !this.renderer || !this.enabled || this.paused) return;

    const zoom = this.map.getZoom();
    const lod = getLodLevel(zoom);
    const lodChanged = lod !== this.lastLod;
    this.lastLod = lod;

    if (lod === "dots") {
      if (this.lastVisible3d > 0) this.hideAll3dMeshes();
      this.emitCappedSet(new Set());
      this.winFrames = 0;
      this.winStartMs = 0;
      this.winRenderMsSum = 0;
      this.lowFpsStreak = 0;
      return;
    }

    if (this.loadState === "idle") {
      this.ensureModelsLoaded();
      return;
    }
    if (this.loadState !== "ready") return;

    const renderT0 = performance.now();
    const nowMs = renderT0;
    if (this.winStartMs === 0) {
      this.winStartMs = nowMs;
      this.winFrames = 0;
      this.winRenderMsSum = 0;
    }

    const center = this.map.getCenter();
    const anchorMerc = this.anchorMerc;
    const meterScale = this.anchorMeterScale;
    if (!Number.isFinite(meterScale) || meterScale <= 0) return;

    const centerMerc = maplibregl.MercatorCoordinate.fromLngLat(center, 0);
    const camCenterDx = (centerMerc.x - anchorMerc.x) / meterScale;
    const camCenterDy = (centerMerc.y - anchorMerc.y) / meterScale;

    const activeCap = this.benchMode ? this.maxBuses : this.effectiveBudget;
    const filterKey = `${center.lng.toFixed(3)},${center.lat.toFixed(3)},${this.buses.length},${activeCap},${this.selectedVehicleNo || ""}`;
    if (this.instancesDirty || filterKey !== this.lastFilterCenterKey) {
      this.lastFilterCenterKey = filterKey;
      const { buses3d, dotFallbackVehicleNos } = select3DBusesWithCap(
        this.buses,
        center.lng,
        center.lat,
        activeCap,
        this.selectedVehicleNo,
      );
      this.cachedBuses3d = buses3d;
      this.lastVisible3d = buses3d.length;
      this.lastCappedCount = dotFallbackVehicleNos.size;
      this.emitCappedSet(dotFallbackVehicleNos);
      this.instancesDirty = true;
    }
    const buses3d = this.cachedBuses3d;

    let anyBearingMoving = false;
    if (!this.reduceMotion) {
      for (const bus of buses3d) {
        const bs = this.bearingStates.get(bus.vehicle_no);
        if (!bs) continue;
        const diff = Math.abs(shortestAngleDeltaDeg(bs.currentBearing, bs.targetBearing));
        if (diff > 0.35) {
          bs.currentBearing = smoothBearingDeg(bs.currentBearing, bs.targetBearing, 0.24);
          anyBearingMoving = true;
        } else {
          bs.currentBearing = bs.targetBearing;
        }
      }
    }

    const lang = getLang();
    const showBoards = lod === "boards" || lod === "plates";
    const showWheels = lod === "boards" || lod === "plates";
    const showPlates = lod === "plates";
    const selUpper = this.selectedVehicleNo ? this.selectedVehicleNo.toUpperCase() : null;

    if (this.instancesDirty || anyBearingMoving || lodChanged) {
      let selectedPos: { dx: number; dy: number } | null = null;
      let trisOnScreen = 0;

      if (this.modelSet === "private") {
        // Pure private multi-LOD instancing — ZERO original models mixed in
        const lodCounts = new Map<string, [number, number, number]>();
        const interiorCounts = new Map<string, number>();
        for (const id of this.privateLodGroups.keys()) {
          lodCounts.set(id, [0, 0, 0]);
          interiorCounts.set(id, 0);
        }

        let usedLod0 = 0;
        let usedLod1 = 0;
        let usedLod2 = 0;

        const brightTint = new THREE.Color(0xffffff);
        const dimTint = new THREE.Color(0x94a3b8);

        for (let idx = 0; idx < buses3d.length; idx++) {
          const bus = buses3d[idx];
          const isSel = Boolean(selUpper && bus.vehicle_no.toUpperCase() === selUpper);
          const privId = resolveModelId(bus, this.availablePrivateIds, "private");
          const groupsTuple = this.privateLodGroups.get(privId);
          if (!groupsTuple) continue;

          let tier: 0 | 1 | 2 = isSel
            ? 0
            : idx < PRIVATE_LOD0_CAP
              ? 0
              : idx < PRIVATE_LOD0_CAP + PRIVATE_LOD1_CAP
                ? 1
                : 2;
          let grp = groupsTuple[tier] ?? groupsTuple[1] ?? groupsTuple[0];
          if (!grp) continue;

          const counts = lodCounts.get(privId)!;
          if (!isSel && counts[tier] >= grp.capacity) {
            if (tier === 0 && groupsTuple[1] && counts[1] < groupsTuple[1].capacity) {
              tier = 1;
              grp = groupsTuple[1]!;
            } else if (tier <= 1 && groupsTuple[2] && counts[2] < groupsTuple[2].capacity) {
              tier = 2;
              grp = groupsTuple[2]!;
            } else {
              continue;
            }
          }
          if (counts[tier] >= grp.capacity) continue;

          const slot = counts[tier];
          counts[tier] = slot + 1;
          if (tier === 0) usedLod0 += 1;
          else if (tier === 1) usedLod1 += 1;
          else usedLod2 += 1;

          const busMerc = maplibregl.MercatorCoordinate.fromLngLat([bus.lon, bus.lat], 0);
          const dx = (busMerc.x - anchorMerc.x) / meterScale;
          const dy = (busMerc.y - anchorMerc.y) / meterScale;
          if (isSel) {
            selectedPos = { dx, dy };
          }

          const bs = this.bearingStates.get(bus.vehicle_no);
          const bearingDeg = bs?.currentBearing ?? bus.heading ?? 0;
          const zLift = isSel ? 0.14 : 0.04 + (idx % 3) * 0.015;
          const sc = isSel ? 1.14 : 1.0;
          this.tmpPos.set(dx, dy, zLift);
          this.tmpEuler.set(Math.PI / 2, 0, (bearingDeg * Math.PI) / 180, "ZYX");
          this.tmpQuat.setFromEuler(this.tmpEuler);
          this.tmpScale.set(sc, sc, sc);
          this.tmpMat4.compose(this.tmpPos, this.tmpQuat, this.tmpScale);

          const instColor = selUpper ? (isSel ? brightTint : dimTint) : brightTint;
          if (grp.opaqueBody.mesh) {
            grp.opaqueBody.mesh.setMatrixAt(slot, this.tmpMat4);
            grp.opaqueBody.mesh.setColorAt(slot, instColor);
          }
          if (grp.livery.mesh) {
            grp.livery.mesh.setMatrixAt(slot, this.tmpMat4);
            grp.livery.mesh.setColorAt(slot, instColor);
          }
          if (tier <= 1) {
            grp.glass.mesh?.setMatrixAt(slot, this.tmpMat4);
            if (showWheels) grp.wheels.mesh?.setMatrixAt(slot, this.tmpMat4);
          }

          if (tier === 0) {
            const intSlot = interiorCounts.get(privId) ?? 0;
            const distFromCenter = Math.hypot(dx - camCenterDx, dy - camCenterDy);
            if (
              (isSel || showPlates) &&
              grp.interior.mesh &&
              intSlot < PRIVATE_LOD0_INTERIOR_CAP &&
              (isSel || distFromCenter <= PRIVATE_INTERIOR_MAX_DIST_M)
            ) {
              grp.interior.mesh.setMatrixAt(intSlot, this.tmpMat4);
              interiorCounts.set(privId, intSlot + 1);
            }

            const cells = this.resolveCachedCells(bus, lang, showBoards || isSel, showPlates || isSel);
            if ((showBoards || isSel) && grp.boards.mesh) {
              grp.boards.mesh.setMatrixAt(slot, this.tmpMat4);
              grp.boards.cellAttr?.setX(slot, cells.board);
            }
            if ((showPlates || isSel) && grp.plates.mesh) {
              grp.plates.mesh.setMatrixAt(slot, this.tmpMat4);
              grp.plates.cellAttr?.setX(slot, cells.plate);
            }
          }
        }

        for (const [id, tuple] of this.privateLodGroups.entries()) {
          const cntArr = lodCounts.get(id)!;
          const intUsed = interiorCounts.get(id) ?? 0;
          for (let tier = 0; tier < 3; tier++) {
            const grp = tuple[tier];
            if (!grp) continue;
            const cnt = cntArr[tier];

            for (const p of [grp.opaqueBody, grp.livery]) {
              if (p.mesh) {
                p.mesh.count = cnt;
                p.mesh.visible = cnt > 0;
                if (cnt > 0) {
                  p.mesh.instanceMatrix.needsUpdate = true;
                  if (p.mesh.instanceColor) p.mesh.instanceColor.needsUpdate = true;
                  trisOnScreen += cnt * p.tris;
                }
              }
            }
            if (grp.glass.mesh) {
              const showG = tier <= 1 && cnt > 0;
              grp.glass.mesh.count = showG ? cnt : 0;
              grp.glass.mesh.visible = showG;
              if (showG) {
                grp.glass.mesh.instanceMatrix.needsUpdate = true;
                trisOnScreen += cnt * grp.glass.tris;
              }
            }
            if (grp.wheels.mesh) {
              const showW = tier <= 1 && showWheels && cnt > 0;
              grp.wheels.mesh.count = showW ? cnt : 0;
              grp.wheels.mesh.visible = showW;
              if (showW) {
                grp.wheels.mesh.instanceMatrix.needsUpdate = true;
                trisOnScreen += cnt * grp.wheels.tris;
              }
            }
            if (tier === 0) {
              if (grp.interior.mesh) {
                const showInt = showPlates && intUsed > 0;
                grp.interior.mesh.count = showInt ? intUsed : 0;
                grp.interior.mesh.visible = showInt;
                if (showInt) {
                  grp.interior.mesh.instanceMatrix.needsUpdate = true;
                  trisOnScreen += intUsed * grp.interior.tris;
                }
              }
              if (grp.boards.mesh) {
                const showB = showBoards && cnt > 0;
                grp.boards.mesh.count = showB ? cnt : 0;
                grp.boards.mesh.visible = showB;
                if (showB) {
                  grp.boards.mesh.instanceMatrix.needsUpdate = true;
                  if (grp.boards.cellAttr) grp.boards.cellAttr.needsUpdate = true;
                  trisOnScreen += cnt * grp.boards.tris;
                }
              }
              if (grp.plates.mesh) {
                const showP = showPlates && cnt > 0;
                grp.plates.mesh.count = showP ? cnt : 0;
                grp.plates.mesh.visible = showP;
                if (showP) {
                  grp.plates.mesh.instanceMatrix.needsUpdate = true;
                  if (grp.plates.cellAttr) grp.plates.cellAttr.needsUpdate = true;
                  trisOnScreen += cnt * grp.plates.tris;
                }
              }
            }
          }
        }

        this.lastPrivateCount = usedLod0 + usedLod1 + usedLod2;
        this.lastOriginalCount = 0;
        this.lastLodCounts = { lod0: usedLod0, lod1: usedLod1, lod2: usedLod2 };
      } else {
        // Original lightweight instanced models
        const countsByOriginal = new Map<string, number>();
        for (const id of this.modelGroups.keys()) countsByOriginal.set(id, 0);

        let originalUsed = 0;
        for (const bus of buses3d) {
          const modelId = resolveModelId(bus, this.availableOriginalIds, "original");
          const grp = this.modelGroups.get(modelId);
          if (!grp) continue;
          const slot = countsByOriginal.get(modelId) ?? 0;
          if (slot >= grp.capacity) continue;
          countsByOriginal.set(modelId, slot + 1);
          originalUsed += 1;

          const busMerc = maplibregl.MercatorCoordinate.fromLngLat([bus.lon, bus.lat], 0);
          const dx = (busMerc.x - anchorMerc.x) / meterScale;
          const dy = (busMerc.y - anchorMerc.y) / meterScale;
          if (selUpper && bus.vehicle_no.toUpperCase() === selUpper) {
            selectedPos = { dx, dy };
          }

          const bs = this.bearingStates.get(bus.vehicle_no);
          const bearingDeg = bs?.currentBearing ?? bus.heading ?? 0;
          this.tmpPos.set(dx, dy, 0);
          this.tmpEuler.set(Math.PI / 2, 0, (bearingDeg * Math.PI) / 180, "ZYX");
          this.tmpQuat.setFromEuler(this.tmpEuler);
          this.tmpScale.set(1, 1, 1);
          this.tmpMat4.compose(this.tmpPos, this.tmpQuat, this.tmpScale);

          grp.body.mesh?.setMatrixAt(slot, this.tmpMat4);
          grp.glass.mesh?.setMatrixAt(slot, this.tmpMat4);
          if (showWheels) grp.wheels.mesh?.setMatrixAt(slot, this.tmpMat4);

          if (showBoards || showPlates) {
            const cells = this.resolveCachedCells(bus, lang, showBoards, showPlates);
            if (showBoards) {
              grp.frontSideBoard.mesh?.setMatrixAt(slot, this.tmpMat4);
              grp.rearBoard.mesh?.setMatrixAt(slot, this.tmpMat4);
              grp.frontSideBoard.cellAttr?.setX(slot, cells.board);
              grp.rearBoard.cellAttr?.setX(slot, cells.rear);
            }
            if (showPlates) {
              grp.plate.mesh?.setMatrixAt(slot, this.tmpMat4);
              grp.plate.cellAttr?.setX(slot, cells.plate);
            }
          }
        }

        for (const [id, grp] of this.modelGroups.entries()) {
          const cnt = countsByOriginal.get(id) ?? 0;
          for (const p of [grp.body, grp.glass]) {
            if (p.mesh) {
              p.mesh.count = cnt;
              p.mesh.visible = cnt > 0;
              if (cnt > 0) {
                p.mesh.instanceMatrix.needsUpdate = true;
                trisOnScreen += cnt * p.tris;
              }
            }
          }
          if (grp.wheels.mesh) {
            const sw = showWheels && cnt > 0;
            grp.wheels.mesh.count = sw ? cnt : 0;
            grp.wheels.mesh.visible = sw;
            if (sw) {
              grp.wheels.mesh.instanceMatrix.needsUpdate = true;
              trisOnScreen += cnt * grp.wheels.tris;
            }
          }
          for (const bp of [grp.frontSideBoard, grp.rearBoard]) {
            if (bp.mesh) {
              const sb = showBoards && cnt > 0;
              bp.mesh.count = sb ? cnt : 0;
              bp.mesh.visible = sb;
              if (sb) {
                bp.mesh.instanceMatrix.needsUpdate = true;
                if (bp.cellAttr) bp.cellAttr.needsUpdate = true;
                trisOnScreen += cnt * bp.tris;
              }
            }
          }
          if (grp.plate.mesh) {
            const sp = showPlates && cnt > 0;
            grp.plate.mesh.count = sp ? cnt : 0;
            grp.plate.mesh.visible = sp;
            if (sp) {
              grp.plate.mesh.instanceMatrix.needsUpdate = true;
              if (grp.plate.cellAttr) grp.plate.cellAttr.needsUpdate = true;
              trisOnScreen += cnt * grp.plate.tris;
            }
          }
        }

        this.lastPrivateCount = 0;
        this.lastOriginalCount = originalUsed;
        this.lastLodCounts = { lod0: originalUsed, lod1: 0, lod2: 0 };
      }

      this.lastTrianglesOnScreen = trisOnScreen;
      this.atlas?.flushIfDirty();

      if (this.ringMesh) {
        if (selectedPos) {
          this.tmpPos.set(selectedPos.dx, selectedPos.dy, 0.08);
          this.tmpQuat.identity();
          this.tmpScale.set(1, 1, 1);
          this.tmpMat4.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
          this.ringMesh.setMatrixAt(0, this.tmpMat4);
          this.ringMesh.count = 1;
          this.ringMesh.visible = true;
          this.ringMesh.instanceMatrix.needsUpdate = true;
        } else {
          this.ringMesh.count = 0;
          this.ringMesh.visible = false;
        }
      }

      this.instancesDirty = false;
    }

    const rawMvp =
      args.defaultProjectionData?.mainMatrix ?? args.modelViewProjectionMatrix;
    this.tmpProj.fromArray(rawMvp as unknown as number[]);
    this.tmpOrigin
      .makeTranslation(anchorMerc.x, anchorMerc.y, 0)
      .scale(this.tmpScale.set(meterScale, meterScale, meterScale));
    this.camera.projectionMatrix.copy(this.tmpProj).multiply(this.tmpOrigin);
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();

    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
    this.lastDrawCalls = this.renderer.info.render.calls;
    this.winRenderMsSum += performance.now() - renderT0;

    if (this.timeToFirst3dMs === null && buses3d.length > 0 && this.firstZoom15AtMs !== null) {
      this.timeToFirst3dMs = Math.round(nowMs - this.firstZoom15AtMs);
      this.onFirstRenderTelemetry?.({
        modelBytes: this.totalModelBytes,
        loadMs: this.timeToFirst3dMs,
      });
    }

    this.winFrames += 1;
    const winDt = nowMs - this.winStartMs;
    if (winDt >= 1000) {
      if (winDt < 4000) {
        const fps = (this.winFrames * 1000) / winDt;
        this.lastFps = fps;
        this.lastAvgFrameMs = winDt / Math.max(1, this.winFrames);
        this.lastAvgRenderMs = this.winRenderMsSum / Math.max(1, this.winFrames);

        if (!this.benchMode && buses3d.length > 0) {
          if (fps < 28) {
            this.lowFpsStreak += 1;
            this.highFpsStreak = 0;
            if (this.lowFpsStreak >= 2 && this.effectiveBudget > 40) {
              this.effectiveBudget = Math.max(36, Math.floor(this.effectiveBudget * 0.65));
              this.instancesDirty = true;
              this.lowFpsStreak = 0;
            } else if (fps < 16 && this.lowFpsStreak >= 4) {
              this.enabled = false;
              this.fallbackReason = "low_fps";
              this.hideAll3dMeshes();
              this.emitCappedSet(new Set());
              this.onFallback?.("low_fps");
            }
          } else if (fps >= 50 && this.effectiveBudget < this.maxBuses) {
            this.lowFpsStreak = 0;
            this.highFpsStreak += 1;
            if (this.highFpsStreak >= 3) {
              this.effectiveBudget = Math.min(this.maxBuses, Math.ceil(this.effectiveBudget * 1.25));
              this.instancesDirty = true;
              this.highFpsStreak = 0;
            }
          } else {
            this.lowFpsStreak = 0;
            this.highFpsStreak = 0;
          }
        }
      }
      this.winStartMs = nowMs;
      this.winFrames = 0;
      this.winRenderMsSum = 0;
    }

    if (anyBearingMoving) {
      this.map.triggerRepaint();
    }
  }

  dispose(): void {
    this.hideAll3dMeshes();
    for (const grp of this.modelGroups.values()) {
      for (const p of [
        grp.body,
        grp.glass,
        grp.wheels,
        grp.frontSideBoard,
        grp.rearBoard,
        grp.plate,
      ]) {
        if (p.mesh) {
          this.scene.remove(p.mesh);
          p.mesh.geometry.dispose();
        }
      }
    }
    this.modelGroups.clear();

    for (const tuple of this.privateLodGroups.values()) {
      for (const grp of tuple) {
        if (!grp) continue;
        for (const p of [
          grp.opaqueBody,
          grp.livery,
          grp.glass,
          grp.wheels,
          grp.interior,
          grp.boards,
          grp.plates,
        ]) {
          if (p.mesh) {
            this.scene.remove(p.mesh);
            p.mesh.geometry.dispose();
          }
        }
      }
    }
    this.privateLodGroups.clear();

    for (const g of this.sharedGeometries) g.dispose();
    this.sharedGeometries = [];
    for (const m of this.sharedMaterials) m.dispose();
    this.sharedMaterials = [];

    if (this.ringMesh) {
      this.scene.remove(this.ringMesh);
      this.ringMesh = null;
    }
    this.ringGeom?.dispose();
    this.ringMat?.dispose();
    this.ringGeom = null;
    this.ringMat = null;

    this.atlasMat?.dispose();
    this.atlasMat = null;
    this.atlas?.dispose();
    this.atlas = null;
    this.cellCache.clear();

    this.dracoLoader?.dispose();
    this.dracoLoader = null;

    this.renderer?.dispose();
    this.renderer = null;
    this.map = null;
  }
}
