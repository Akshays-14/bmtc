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
  timeToFirst3dMs: number | null;
  visible3dCount: number;
  privateHighDetailCount: number;
  originalInstancedCount: number;
  cappedDotCount: number;
  drawCalls: number;
  fps: number;
  avgFrameMs: number;
  atlasUsedCells: number;
  atlasCapacity: number;
  fallbackReason: string | null;
}

interface ModelParts {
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
  body: THREE.InstancedMesh | null;
  glass: THREE.InstancedMesh | null;
  wheels: THREE.InstancedMesh | null;
  frontSideBoard: THREE.InstancedMesh | null;
  rearBoard: THREE.InstancedMesh | null;
  plate: THREE.InstancedMesh | null;
  frontSideAttr: THREE.InstancedBufferAttribute | null;
  rearAttr: THREE.InstancedBufferAttribute | null;
  plateAttr: THREE.InstancedBufferAttribute | null;
}

type PrivatePartRole = "body" | "glass" | "interior" | "wheels" | "board" | "plate";

interface PrivateSharedPart {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  role: PrivatePartRole;
}

interface PrivateModelTemplate {
  id: string;
  triangles: number;
  parts: PrivateSharedPart[];
}

interface PrivateSlot {
  group: THREE.Group;
  modelId: string | null;
  meshNodes: Array<{ mesh: THREE.Mesh; role: PrivatePartRole; origMat: THREE.Material }>;
}

interface BearingState {
  currentBearing: number;
  targetBearing: number;
  lastLat: number;
  lastLon: number;
}

const BENGALURU_ANCHOR: [number, number] = [77.5946, 12.9716];
const MAX_PRIVATE_HIGH_DETAIL = 40;
const PRIVATE_INTERIOR_MAX_DIST_M = 75;

function toGeometryFromSplit(split: SplitGeometryData | null): THREE.BufferGeometry | null {
  if (!split || split.positions.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(split.positions, 3));
  geom.setAttribute("normal", new THREE.BufferAttribute(split.normals, 3));
  geom.setAttribute("uv", new THREE.BufferAttribute(split.uvs, 2));
  geom.setIndex(new THREE.BufferAttribute(split.indices, 1));
  return geom;
}

function bakeAndMergeMeshes(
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
    const g = g0.index ? g0.toNonIndexed() : g0;
    if (g !== g0) g0.dispose();
    if (!g.attributes.normal) g.computeVertexNormals();
    if (!g.attributes.uv) {
      const vc = g.attributes.position.count;
      g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(vc * 2), 2));
    }

    // Bake material color into COLOR_0 so multi-mesh body merges into ONE draw call
    const col = rawMat?.color ?? new THREE.Color(0.8, 0.8, 0.8);
    const vc = g.attributes.position.count;
    const colors = new Float32Array(vc * 3);
    for (let i = 0; i < vc; i++) {
      colors[i * 3] = col.r;
      colors[i * 3 + 1] = col.g;
      colors[i * 3 + 2] = col.b;
    }
    g.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    for (const key of Object.keys(g.attributes)) {
      if (key !== "position" && key !== "normal" && key !== "uv" && key !== "color") {
        g.deleteAttribute(key);
      }
    }
    parts.push(g);
  });

  if (parts.length === 0) return null;
  const merged = parts.length === 1 ? parts[0] : mergeGeometries(parts, false);
  if (parts.length > 1) parts.forEach((p) => p.dispose());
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
    const g = mesh.geometry.clone();
    g.applyMatrix4(mesh.matrixWorld);
    if (!g.attributes.normal) g.computeVertexNormals();
    for (const k of Object.keys(g.attributes)) {
      if (k !== "position" && k !== "normal" && k !== "uv") g.deleteAttribute(k);
    }
    parts.push(g);
  });
  if (parts.length === 0) return null;
  const merged = parts.length === 1 ? parts[0] : mergeGeometries(parts, false);
  if (parts.length > 1) parts.forEach((p) => p.dispose());
  return merged;
}

function createInstanced(
  geom: THREE.BufferGeometry | null,
  mat: THREE.Material | null,
  capacity: number,
  withCellAttr = false,
): { mesh: THREE.InstancedMesh | null; cellAttr: THREE.InstancedBufferAttribute | null } {
  if (!geom || !mat) return { mesh: null, cellAttr: null };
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
  return { mesh, cellAttr };
}

export interface Bus3DLayerOptions {
  modelSet?: ModelSetKind;
  maxBuses?: number;
  manifestUrl?: string;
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
  private fallbackManifestUrl: string;
  private dracoDecoderPath: string;
  private maxBuses: number;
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
  private modelGroups = new Map<string, ModelInstancedGroup>();
  private availableOriginalIds = new Set<string>();
  private availablePrivateIds = new Set<string>();
  private privateTemplates = new Map<string, PrivateModelTemplate>();
  private privatePool: PrivateSlot[] = [];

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
  private fallbackReason: string | null = null;

  private winFrames = 0;
  private winStartMs = 0;
  private lowFpsStreak = 0;
  private lastFps = 60;
  private lastAvgFrameMs = 16.7;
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
    this.maxBuses = opts.maxBuses ?? 400;
    this.fallbackManifestUrl = opts.fallbackManifestUrl ?? "/assets/models-original/models.json";
    this.manifestUrl =
      opts.manifestUrl ??
      (this.modelSet === "private"
        ? "/assets/models-private/models.json"
        : "/assets/models-original/models.json");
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

    const amb = new THREE.AmbientLight(0xffffff, 0.45);
    const hemi = new THREE.HemisphereLight(0xf8fafc, 0x94a3b8, 1.45);
    const dir = new THREE.DirectionalLight(0xffffff, 1.05);
    dir.position.set(18, 25, 42);
    this.scene.add(amb, hemi, dir);

    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 2048;
    this.atlas = new TextAtlasManager(Number(maxTex));
    this.atlasMat = this.atlas.createInstancedAtlasMaterial();

    this.ringGeom = new THREE.RingGeometry(5.6, 7.2, 28);
    this.ringMat = new THREE.MeshBasicMaterial({
      color: 0x06b6d4,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.92,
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
    this.winFrames = 0;
    this.winStartMs = 0;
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
  }

  setBenchMode(val: boolean): void {
    this.benchMode = val;
    this.lowFpsStreak = 0;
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
      if (!seen.has(k)) this.bearingStates.delete(k);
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
      timeToFirst3dMs: this.timeToFirst3dMs,
      visible3dCount: this.lastVisible3d,
      privateHighDetailCount: this.lastPrivateCount,
      originalInstancedCount: this.lastOriginalCount,
      cappedDotCount: this.lastCappedCount,
      drawCalls: this.lastDrawCalls,
      fps: Number(this.lastFps.toFixed(1)),
      avgFrameMs: Number(this.lastAvgFrameMs.toFixed(2)),
      atlasUsedCells: this.atlas?.cache.size ?? 0,
      atlasCapacity: this.atlas?.cache.capacity ?? 0,
      fallbackReason: this.fallbackReason,
    };
  }

  private hideAll3dMeshes(): void {
    for (const grp of this.modelGroups.values()) {
      for (const m of [
        grp.body,
        grp.glass,
        grp.wheels,
        grp.frontSideBoard,
        grp.rearBoard,
        grp.plate,
      ]) {
        if (m) {
          m.count = 0;
          m.visible = false;
        }
      }
    }
    for (const slot of this.privatePool) {
      slot.group.visible = false;
    }
    if (this.ringMesh) {
      this.ringMesh.count = 0;
      this.ringMesh.visible = false;
    }
    this.lastVisible3d = 0;
    this.lastPrivateCount = 0;
    this.lastOriginalCount = 0;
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

    const loadedParts: ModelParts[] = [];
    for (const entry of manifest.models) {
      const url = `${baseDir}${entry.file}?v=${encodeURIComponent(manifest.version || "orig1")}`;
      const mResp = await fetch(url);
      if (!mResp.ok) throw new Error(`Original model ${entry.file} HTTP ${mResp.status}`);
      const buf = await mResp.arrayBuffer();
      bytes += buf.byteLength;
      const gltf = await loader.parseAsync(buf, baseDir);

      // Original set: combine body_main + body_stripe + roof + trim + lights into ONE vertex-colored body mesh
      const bodyPart = bakeAndMergeMeshes(gltf.scene, [
        "body_main",
        "body_stripe",
        "roof",
        "trim",
        "lights_front",
        "lights_rear",
      ]);
      const glassPart = bakeAndMergeMeshes(gltf.scene, ["glass"], {
        transparent: true,
        opacity: 0.72,
        roughness: 0.14,
      });
      const wheelsPart = bakeAndMergeMeshes(gltf.scene, ["wheels", "wheel_hubs"], {
        roughness: 0.85,
      });

      // Split unified board_surface (3 quads: z>+1 front, z<-1 rear, x>+0.5 side) & plate_surface (2 quads)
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
    const cap = this.modelSet === "private" ? Math.max(10, this.maxBuses - MAX_PRIVATE_HIGH_DETAIL) : this.maxBuses;
    for (const mp of loadedParts) {
      const bodyI = createInstanced(mp.body, mp.bodyMaterial, cap, false);
      const glassI = createInstanced(mp.glass, mp.glassMaterial, cap, false);
      const wheelsI = createInstanced(mp.wheels, mp.wheelsMaterial, cap, false);
      const fsI = createInstanced(mp.frontSideBoard, this.atlasMat, cap, true);
      const rearI = createInstanced(mp.rearBoard, this.atlasMat, cap, true);
      const plateI = createInstanced(mp.plate, this.atlasMat, cap, true);

      const group: ModelInstancedGroup = {
        id: mp.id,
        capacity: cap,
        body: bodyI.mesh,
        glass: glassI.mesh,
        wheels: wheelsI.mesh,
        frontSideBoard: fsI.mesh,
        rearBoard: rearI.mesh,
        plate: plateI.mesh,
        frontSideAttr: fsI.cellAttr,
        rearAttr: rearI.cellAttr,
        plateAttr: plateI.cellAttr,
      };
      for (const m of [
        group.body,
        group.glass,
        group.wheels,
        group.frontSideBoard,
        group.rearBoard,
        group.plate,
      ]) {
        if (m) {
          m.visible = false;
          this.scene.add(m);
        }
      }
      this.modelGroups.set(mp.id, group);
      this.availableOriginalIds.add(mp.id);
    }

    if (this.modelSet === "original") {
      this.totalModelTriangles = trisSum;
    }
    return bytes;
  }

  private async loadPrivateSet(loader: GLTFLoader, privUrl: string): Promise<number> {
    const resp = await fetch(privUrl);
    if (!resp.ok) throw new Error(`Private manifest ${privUrl} HTTP ${resp.status}`);
    const manifest = (await resp.json()) as ModelManifest;
    const baseDir = privUrl.replace(/[^/]+$/, "");
    let bytes = 0;
    let trisSum = 0;

    for (const entry of manifest.models) {
      const url = `${baseDir}${entry.file}?v=${encodeURIComponent(manifest.version || "priv1")}`;
      const mResp = await fetch(url);
      if (!mResp.ok) throw new Error(`Private model ${entry.file} HTTP ${mResp.status}`);
      const buf = await mResp.arrayBuffer();
      bytes += buf.byteLength;
      const gltf = await loader.parseAsync(buf, baseDir);
      gltf.scene.updateMatrixWorld(true);

      const parts: PrivateSharedPart[] = [];
      let modelTris = 0;

      gltf.scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh) return;

        const geom = mesh.geometry.clone();
        geom.applyMatrix4(mesh.matrixWorld);
        // Verified private models face +X; rotate -90 deg around Y at load time so nose faces +Z
        geom.rotateY(-Math.PI / 2);
        this.sharedGeometries.push(geom);

        const idxCnt = geom.index ? geom.index.count : geom.attributes.position.count;
        modelTris += Math.floor(idxCnt / 3);

        const rawMat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.Material;
        const mName = (rawMat?.name || "").toLowerCase();
        const meshName = (mesh.name || obj.parent?.name || "").toLowerCase();

        let role: PrivatePartRole = "body";
        if (meshName.includes("interior")) role = "interior";
        else if (meshName.includes("glass")) role = "glass";
        else if (meshName.includes("wheel")) role = "wheels";
        else if (mName.endsWith("_plate")) role = "plate";
        else if (mName.endsWith("_board") || mName.endsWith("_sideled") || mName.endsWith("_boardin")) role = "board";

        if (rawMat) {
          (rawMat as THREE.MeshStandardMaterial).side = THREE.DoubleSide;
          if (role === "glass") {
            rawMat.transparent = true;
            rawMat.depthWrite = false;
          }
          this.sharedMaterials.push(rawMat);
        }

        parts.push({ geometry: geom, material: rawMat, role });
      });

      trisSum += modelTris;
      this.privateTemplates.set(entry.id, { id: entry.id, triangles: modelTris, parts });
      this.availablePrivateIds.add(entry.id);
    }

    // Create reusable pool of MAX_PRIVATE_HIGH_DETAIL groups (never allocate per frame)
    for (let i = 0; i < MAX_PRIVATE_HIGH_DETAIL; i++) {
      const grp = new THREE.Group();
      grp.visible = false;
      this.scene.add(grp);
      this.privatePool.push({ group: grp, modelId: null, meshNodes: [] });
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

      let bytes = 0;
      if (this.modelSet === "private") {
        // Load private models (<=40 nearest) AND light original fallback models (buses 41..400)
        const [privBytes] = await Promise.all([
          this.loadPrivateSet(loader, this.manifestUrl),
          this.loadOriginalSet(loader, this.fallbackManifestUrl),
        ]);
        bytes = privBytes;
      } else {
        bytes = await this.loadOriginalSet(loader, this.manifestUrl);
      }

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

  private assignPrivatePoolSlot(slot: PrivateSlot, template: PrivateModelTemplate): void {
    if (slot.modelId === template.id) return;
    while (slot.group.children.length > 0) {
      slot.group.remove(slot.group.children[0]);
    }
    slot.meshNodes = [];
    for (const part of template.parts) {
      // Share exact BufferGeometry + shared base Material across all instances of one model
      const m = new THREE.Mesh(part.geometry, part.material);
      slot.group.add(m);
      slot.meshNodes.push({ mesh: m, role: part.role, origMat: part.material });
    }
    slot.modelId = template.id;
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
      this.lowFpsStreak = 0;
      return;
    }

    if (this.loadState === "idle") {
      this.ensureModelsLoaded();
      return;
    }
    if (this.loadState !== "ready") return;

    const nowMs = performance.now();
    if (this.winStartMs === 0) {
      this.winStartMs = nowMs;
      this.winFrames = 0;
    }

    const center = this.map.getCenter();
    const anchorMerc = this.anchorMerc;
    const meterScale = this.anchorMeterScale;
    if (!Number.isFinite(meterScale) || meterScale <= 0) return;

    const centerMerc = maplibregl.MercatorCoordinate.fromLngLat(center, 0);
    const camCenterDx = (centerMerc.x - anchorMerc.x) / meterScale;
    const camCenterDy = (centerMerc.y - anchorMerc.y) / meterScale;

    const filterKey = `${center.lng.toFixed(3)},${center.lat.toFixed(3)},${this.buses.length},${this.selectedVehicleNo || ""}`;
    if (this.instancesDirty || filterKey !== this.lastFilterCenterKey) {
      this.lastFilterCenterKey = filterKey;
      const { buses3d, dotFallbackVehicleNos } = select3DBusesWithCap(
        this.buses,
        center.lng,
        center.lat,
        this.maxBuses,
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
      const countsByOriginal = new Map<string, number>();
      for (const id of this.modelGroups.keys()) countsByOriginal.set(id, 0);

      let privateUsed = 0;
      let originalUsed = 0;
      let selectedPos: { dx: number; dy: number } | null = null;

      const privateCap = this.modelSet === "private" ? MAX_PRIVATE_HIGH_DETAIL : 0;
      const privateBuses = buses3d.slice(0, privateCap);
      const instancedBuses = buses3d.slice(privateCap);

      // 1) Render <=40 nearest buses with private high-detail shared templates (when modelSet === "private")
      for (let i = 0; i < this.privatePool.length; i++) {
        const slot = this.privatePool[i];
        if (i >= privateBuses.length) {
          slot.group.visible = false;
          continue;
        }
        const bus = privateBuses[i];
        const privId = resolveModelId(bus, this.availablePrivateIds, "private");
        const tpl = this.privateTemplates.get(privId);
        if (!tpl) {
          slot.group.visible = false;
          continue;
        }
        this.assignPrivatePoolSlot(slot, tpl);

        const busMerc = maplibregl.MercatorCoordinate.fromLngLat([bus.lon, bus.lat], 0);
        const dx = (busMerc.x - anchorMerc.x) / meterScale;
        const dy = (busMerc.y - anchorMerc.y) / meterScale;
        if (selUpper && bus.vehicle_no.toUpperCase() === selUpper) {
          selectedPos = { dx, dy };
        }

        const bs = this.bearingStates.get(bus.vehicle_no);
        const bearingDeg = bs?.currentBearing ?? bus.heading ?? 0;
        slot.group.position.set(dx, dy, 0);
        slot.group.rotation.set(Math.PI / 2, 0, (bearingDeg * Math.PI) / 180, "ZYX");
        slot.group.visible = true;
        privateUsed += 1;

        const distFromCenter = Math.hypot(dx - camCenterDx, dy - camCenterDy);
        const routeTxt = bus.route_no || "BMTC";
        const destTxt = resolveDestinationLabel(bus, lang);
        const boardMat =
          showBoards && this.atlas
            ? this.atlas.getPrivateAtlasMaterial(
                this.atlas.getCell("board", routeTxt, destTxt, lang),
                "board",
              )
            : null;
        const plateMat =
          showPlates && this.atlas
            ? this.atlas.getPrivateAtlasMaterial(
                this.atlas.getCell("plate", "IND", formatPlateText(bus.vehicle_no), "en"),
                "plate",
              )
            : null;

        for (const mn of slot.meshNodes) {
          if (mn.role === "interior") {
            mn.mesh.visible = showBoards && distFromCenter <= PRIVATE_INTERIOR_MAX_DIST_M;
          } else if (mn.role === "wheels") {
            mn.mesh.visible = showWheels;
          } else if (mn.role === "board") {
            mn.mesh.visible = true;
            mn.mesh.material = boardMat ?? mn.origMat;
          } else if (mn.role === "plate") {
            mn.mesh.visible = true;
            mn.mesh.material = plateMat ?? mn.origMat;
          } else {
            mn.mesh.visible = true;
          }
        }
      }

      // 2) Render lightweight InstancedMesh models (all 400 in "original", or buses 41..400 in "private")
      for (const bus of instancedBuses) {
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

        grp.body?.setMatrixAt(slot, this.tmpMat4);
        grp.glass?.setMatrixAt(slot, this.tmpMat4);
        if (showWheels) grp.wheels?.setMatrixAt(slot, this.tmpMat4);

        if (showBoards && this.atlas) {
          const routeTxt = bus.route_no || "BMTC";
          const destTxt = resolveDestinationLabel(bus, lang);
          const boardCell = this.atlas.getCell("board", routeTxt, destTxt, lang);
          const rearCell = this.atlas.getCell("rear", routeTxt, destTxt, lang);
          grp.frontSideBoard?.setMatrixAt(slot, this.tmpMat4);
          grp.rearBoard?.setMatrixAt(slot, this.tmpMat4);
          grp.frontSideAttr?.setX(slot, boardCell);
          grp.rearAttr?.setX(slot, rearCell);
        }
        if (showPlates && this.atlas) {
          const plateCell = this.atlas.getCell(
            "plate",
            "IND",
            formatPlateText(bus.vehicle_no),
            "en",
          );
          grp.plate?.setMatrixAt(slot, this.tmpMat4);
          grp.plateAttr?.setX(slot, plateCell);
        }
      }

      for (const [id, grp] of this.modelGroups.entries()) {
        const cnt = countsByOriginal.get(id) ?? 0;
        if (grp.body) {
          grp.body.count = cnt;
          grp.body.visible = cnt > 0;
          if (cnt > 0) grp.body.instanceMatrix.needsUpdate = true;
        }
        if (grp.glass) {
          grp.glass.count = cnt;
          grp.glass.visible = cnt > 0;
          if (cnt > 0) grp.glass.instanceMatrix.needsUpdate = true;
        }
        if (grp.wheels) {
          grp.wheels.count = showWheels ? cnt : 0;
          grp.wheels.visible = showWheels && cnt > 0;
          if (grp.wheels.visible) grp.wheels.instanceMatrix.needsUpdate = true;
        }
        if (grp.frontSideBoard) {
          grp.frontSideBoard.count = showBoards ? cnt : 0;
          grp.frontSideBoard.visible = showBoards && cnt > 0;
          if (grp.frontSideBoard.visible) {
            grp.frontSideBoard.instanceMatrix.needsUpdate = true;
            if (grp.frontSideAttr) grp.frontSideAttr.needsUpdate = true;
          }
        }
        if (grp.rearBoard) {
          grp.rearBoard.count = showBoards ? cnt : 0;
          grp.rearBoard.visible = showBoards && cnt > 0;
          if (grp.rearBoard.visible) {
            grp.rearBoard.instanceMatrix.needsUpdate = true;
            if (grp.rearAttr) grp.rearAttr.needsUpdate = true;
          }
        }
        if (grp.plate) {
          grp.plate.count = showPlates ? cnt : 0;
          grp.plate.visible = showPlates && cnt > 0;
          if (grp.plate.visible) {
            grp.plate.instanceMatrix.needsUpdate = true;
            if (grp.plateAttr) grp.plateAttr.needsUpdate = true;
          }
        }
      }

      this.lastPrivateCount = privateUsed;
      this.lastOriginalCount = originalUsed;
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
        if (!this.benchMode && buses3d.length > 0 && fps < 18) {
          this.lowFpsStreak += 1;
          if (this.lowFpsStreak >= 4) {
            this.enabled = false;
            this.fallbackReason = "low_fps";
            this.hideAll3dMeshes();
            this.emitCappedSet(new Set());
            this.onFallback?.("low_fps");
          }
        } else {
          this.lowFpsStreak = 0;
        }
      }
      this.winStartMs = nowMs;
      this.winFrames = 0;
    }

    if (anyBearingMoving) {
      this.map.triggerRepaint();
    }
  }

  dispose(): void {
    this.hideAll3dMeshes();
    for (const grp of this.modelGroups.values()) {
      for (const m of [
        grp.body,
        grp.glass,
        grp.wheels,
        grp.frontSideBoard,
        grp.rearBoard,
        grp.plate,
      ]) {
        if (m) {
          this.scene.remove(m);
          m.geometry.dispose();
        }
      }
    }
    this.modelGroups.clear();

    for (const slot of this.privatePool) {
      this.scene.remove(slot.group);
    }
    this.privatePool = [];
    this.privateTemplates.clear();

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

    this.dracoLoader?.dispose();
    this.dracoLoader = null;

    this.renderer?.dispose();
    this.renderer = null;
    this.map = null;
  }
}
