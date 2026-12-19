import * as THREE from "three";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { formatPlateText, type ModelManifest, type ModelSetKind } from "./bus3dUtils";
import { TextAtlasManager } from "./textAtlas";

export interface ModelGalleryOptions {
  modelSet: ModelSetKind;
  dracoDecoderPath?: string;
}

type GalleryViewMode = "front" | "side" | "rear" | "lods";

export async function mountModelGallery(opts: ModelGalleryOptions): Promise<void> {
  const rootEl = document.body;
  rootEl.innerHTML = "";
  rootEl.style.cssText =
    "margin:0;background:#0f172a;color:#f8fafc;font-family:system-ui,sans-serif;overflow:hidden;";

  const toolbar = document.createElement("div");
  toolbar.id = "gallery-toolbar";
  toolbar.style.cssText =
    "position:fixed;top:10px;left:10px;right:10px;z-index:20;display:flex;flex-wrap:wrap;gap:8px;align-items:center;background:rgba(15,23,42,0.88);padding:10px 14px;border-radius:14px;border:1px solid #334155;";
  toolbar.innerHTML = `
    <strong style="font-size:14px">3D Model Inspector (${opts.modelSet})</strong>
    <span style="font-size:12px;color:#94a3b8">All buses rotated to +Z forward (orange arrow = +Z heading)</span>
    <div style="display:flex;gap:6px;margin-left:auto;flex-wrap:wrap">
      <button type="button" data-view="front" class="gal-btn">Front / Boards</button>
      <button type="button" data-view="side" class="gal-btn">Side + Side LED</button>
      <button type="button" data-view="rear" class="gal-btn">Rear / Plate</button>
      <button type="button" data-view="lods" class="gal-btn">LOD0 / LOD1 / LOD2</button>
    </div>
    <div id="gallery-status" style="width:100%;font-size:12px;color:#38bdf8">Loading models…</div>
  `;
  rootEl.appendChild(toolbar);

  toolbar.querySelectorAll<HTMLButtonElement>(".gal-btn").forEach((b) => {
    b.style.cssText =
      "padding:6px 12px;border-radius:8px;border:1px solid #475569;background:#1e293b;color:#f8fafc;cursor:pointer;font-size:12px;font-weight:600;";
  });

  const canvas = document.createElement("canvas");
  canvas.style.cssText = "display:block;width:100vw;height:100vh;";
  rootEl.appendChild(canvas);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x1e293b);

  const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.2, 400);
  scene.add(new THREE.AmbientLight(0xffffff, 0.65));
  scene.add(new THREE.HemisphereLight(0xf8fafc, 0x334155, 1.35));
  const dir = new THREE.DirectionalLight(0xffffff, 1.25);
  dir.position.set(18, 28, 24);
  scene.add(dir);

  const grid = new THREE.GridHelper(90, 45, 0x475569, 0x334155);
  scene.add(grid);

  const atlas = new TextAtlasManager(2048);
  const atlasMat = atlas.createInstancedAtlasMaterial();
  const draco = new DRACOLoader();
  draco.setDecoderPath(opts.dracoDecoderPath ?? "/assets/draco/");
  const loader = new GLTFLoader();
  loader.setDRACOLoader(draco);

  const manifestUrl =
    opts.modelSet === "private"
      ? "/assets/models-private/models.json"
      : "/assets/models-original/models.json";
  const manifest = (await (await fetch(manifestUrl)).json()) as ModelManifest;
  const baseDir = manifestUrl.replace(/[^/]+$/, "");

  const lodManifest =
    opts.modelSet === "private"
      ? await fetch("/assets/models-private-lod/models.json")
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
      : null;

  const groupAll = new THREE.Group();
  const groupLods = new THREE.Group();
  groupLods.visible = false;
  scene.add(groupAll, groupLods);

  const boardCell = atlas.getCell("board", "500-CA", "Kempegowda Bus Station", "en");
  const plateCell = atlas.getCell("plate", "IND", formatPlateText("KA57F5808"), "en");
  atlas.flushIfDirty();

  const sampleSummary: string[] = [];

  function buildPreparedDisplay(gltfScene: THREE.Object3D, isPrivate: boolean): void {
    gltfScene.updateMatrixWorld(true);
    const meshesToMutate: Array<{ mesh: THREE.Mesh; matName: string }> = [];
    gltfScene.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (!m.isMesh) return;
      if (isPrivate) {
        m.geometry = m.geometry.clone();
        m.geometry.applyMatrix4(m.matrixWorld);
        m.geometry.rotateY(-Math.PI / 2);
        m.position.set(0, 0, 0);
        m.rotation.set(0, 0, 0);
        m.scale.set(1, 1, 1);
      }
      const rawMat = (Array.isArray(m.material) ? m.material[0] : m.material) as THREE.Material | undefined;
      if (rawMat) (rawMat as THREE.MeshStandardMaterial).side = THREE.DoubleSide;
      const mn = (rawMat?.name || "").toLowerCase();
      meshesToMutate.push({ mesh: m, matName: mn });
    });
    if (isPrivate) {
      // Clear parent group transforms so rotated world geometries sit cleanly
      gltfScene.traverse((obj) => {
        if (obj !== gltfScene) {
          obj.position.set(0, 0, 0);
          obj.rotation.set(0, 0, 0);
          obj.scale.set(1, 1, 1);
        }
      });
    }

    for (const { mesh, matName } of meshesToMutate) {
      const isPlate =
        (isPrivate && matName.endsWith("_plate") && matName !== "aluminium_plate") ||
        (!isPrivate && mesh.name === "plate_surface");
      const isBoard =
        (isPrivate && (matName.endsWith("_board") || matName.endsWith("_sideled") || matName.endsWith("_boardin"))) ||
        (!isPrivate && mesh.name === "board_surface");

      if (!isBoard && !isPlate) continue;
      if (isPrivate) {
        const uvAttr = mesh.geometry.attributes.uv as THREE.BufferAttribute | undefined;
        if (uvAttr) {
          for (let i = 0; i < uvAttr.count; i++) {
            uvAttr.setY(i, 1.0 - uvAttr.getY(i));
          }
          uvAttr.needsUpdate = true;
        }
      }
      const cellIdx = isPlate ? plateCell : boardCell;
      const attr = new THREE.InstancedBufferAttribute(new Float32Array([cellIdx]), 1);
      mesh.geometry.setAttribute("aCellIndex", attr);
      const im = new THREE.InstancedMesh(mesh.geometry, atlasMat, 1);
      im.setMatrixAt(0, new THREE.Matrix4());
      im.instanceMatrix.needsUpdate = true;
      mesh.visible = false;
      mesh.parent?.add(im);
    }
  }

  function addHeadingArrow(parent: THREE.Object3D, zFront = 7.0): void {
    const arrow = new THREE.ArrowHelper(
      new THREE.Vector3(0, 0, 1),
      new THREE.Vector3(0, 0.15, zFront),
      2.6,
      0xf97316,
      0.8,
      0.55,
    );
    parent.add(arrow);
  }

  // Row spacing across X for all 6 models
  const spacingX = 5.4;
  const startX = -((manifest.models.length - 1) * spacingX) / 2;

  for (let idx = 0; idx < manifest.models.length; idx++) {
    const entry = manifest.models[idx];
    const buf = await (await fetch(`${baseDir}${entry.file}`)).arrayBuffer();
    const gltf = await loader.parseAsync(buf, baseDir);
    buildPreparedDisplay(gltf.scene, opts.modelSet === "private");

    const wrapper = new THREE.Group();
    wrapper.position.set(startX + idx * spacingX, 0, 0);
    wrapper.add(gltf.scene);
    addHeadingArrow(wrapper, 6.8);
    groupAll.add(wrapper);
    sampleSummary.push(`${entry.id} (${(entry as { triangles?: number }).triangles ?? "?"} tris)`);

    // Add LOD0 / LOD1 / LOD2 side-by-side comparison for the first private model (ordinary-bs4 / vajra-volvo)
    if (opts.modelSet === "private" && idx === 2 && lodManifest) {
      const lodEntry = (lodManifest.models as Array<{ id: string; lod1File: string; lod2File: string; lod0Triangles: number; lod1Triangles: number; lod2Triangles: number }>).find(
        (m) => m.id === entry.id,
      );
      if (lodEntry) {
        const g0 = (await loader.parseAsync(buf, baseDir)).scene;
        buildPreparedDisplay(g0, true);
        const w0 = new THREE.Group();
        w0.position.set(-6.0, 0, 0);
        w0.add(g0);
        addHeadingArrow(w0, 7.0);

        const b1 = await (await fetch(`/assets/models-private-lod/${lodEntry.lod1File}`)).arrayBuffer();
        const g1 = (await loader.parseAsync(b1, "/assets/models-private-lod/")).scene;
        buildPreparedDisplay(g1, true);
        const w1 = new THREE.Group();
        w1.position.set(0, 0, 0);
        w1.add(g1);
        addHeadingArrow(w1, 7.0);

        const b2 = await (await fetch(`/assets/models-private-lod/${lodEntry.lod2File}`)).arrayBuffer();
        const g2 = (await loader.parseAsync(b2, "/assets/models-private-lod/")).scene;
        buildPreparedDisplay(g2, true);
        const w2 = new THREE.Group();
        w2.position.set(6.0, 0, 0);
        w2.add(g2);
        addHeadingArrow(w2, 7.0);

        groupLods.add(w0, w1, w2);
      }
    }
  }

  let viewMode: GalleryViewMode = (new URLSearchParams(window.location.search).get("view") as GalleryViewMode) || "front";
  const setCameraForMode = (mode: GalleryViewMode) => {
    viewMode = mode;
    groupAll.visible = mode !== "lods";
    groupLods.visible = mode === "lods";
    if (mode === "front") {
      camera.position.set(0, 5.4, 24);
      camera.lookAt(0, 1.5, 4);
    } else if (mode === "side") {
      camera.position.set(22, 6.2, 10);
      camera.lookAt(0, 1.6, 1.5);
    } else if (mode === "rear") {
      camera.position.set(0, 4.8, -23);
      camera.lookAt(0, 1.2, -3);
    } else {
      camera.position.set(0, 6.0, 21);
      camera.lookAt(0, 1.5, 1.5);
    }
    const status = document.getElementById("gallery-status");
    if (status) {
      status.textContent =
        mode === "lods"
          ? "Side-by-side LOD comparison (left=LOD0 full 57.9k tris, middle=LOD1 9.9k tris, right=LOD2 2.3k tris)"
          : `Loaded ${manifest.models.length} models (+Z arrow forward): ${sampleSummary.join(" · ")}`;
    }
  };

  setCameraForMode(viewMode);
  toolbar.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setCameraForMode((btn.dataset.view as GalleryViewMode) || "front");
    });
  });

  window.addEventListener("resize", () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // Expose non-essential unused mergeGeometries import usage check safely
  void mergeGeometries;

  const loop = () => {
    renderer.render(scene, camera);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}
