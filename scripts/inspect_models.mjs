/**
 * Inspect every GLB in frontend/public/assets/models/ (or custom dir arg)
 * and print size, triangle count, mesh/node names, materials, textures,
 * Draco/WebP usage, bounding box, and real-world dimensions.
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const requireFromFrontend = createRequire(path.join(ROOT, "frontend", "package.json"));

const { NodeIO } = requireFromFrontend("@gltf-transform/core");
const { ALL_EXTENSIONS } = requireFromFrontend("@gltf-transform/extensions");
const draco3d = requireFromFrontend("draco3dgltf");

const TARGET_DIR = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(ROOT, "frontend", "public", "assets", "models");

async function inspectAll() {
  if (!fs.existsSync(TARGET_DIR)) {
    console.error(`Directory not found: ${TARGET_DIR}`);
    process.exit(1);
  }

  const glbs = fs
    .readdirSync(TARGET_DIR)
    .filter((f) => f.toLowerCase().endsWith(".glb"))
    .sort();

  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({
      "draco3d.decoder": await draco3d.createDecoderModule(),
      "draco3d.encoder": await draco3d.createEncoderModule(),
    });

  const rows = [];
  for (const file of glbs) {
    const full = path.join(TARGET_DIR, file);
    const stat = fs.statSync(full);
    const raw = fs.readFileSync(full);
    const hasDracoRaw = raw.includes(Buffer.from("KHR_draco_mesh_compression"));
    const hasWebpRaw = raw.includes(Buffer.from("EXT_texture_webp")) || raw.includes(Buffer.from("image/webp"));

    const doc = await io.read(full);
    const root = doc.getRoot();
    const nodes = root.listNodes().map((n) => n.getName() || "(unnamed)");
    const meshes = root.listMeshes().map((m) => m.getName() || "(unnamed)");
    const materials = root.listMaterials().map((m) => m.getName() || "(unnamed)");
    const textures = root.listTextures().map((t) => `${t.getName() || "tex"} (${t.getMimeType()})`);

    let triangles = 0;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    for (const mesh of root.listMeshes()) {
      for (const prim of mesh.listPrimitives()) {
        const indices = prim.getIndices();
        const pos = prim.getAttribute("POSITION");
        if (indices) {
          triangles += Math.floor(indices.getCount() / 3);
        } else if (pos) {
          triangles += Math.floor(pos.getCount() / 3);
        }
        if (pos) {
          const arr = pos.getArray();
          for (let i = 0; i < arr.length; i += 3) {
            if (arr[i] < minX) minX = arr[i];
            if (arr[i + 1] < minY) minY = arr[i + 1];
            if (arr[i + 2] < minZ) minZ = arr[i + 2];
            if (arr[i] > maxX) maxX = arr[i];
            if (arr[i + 1] > maxY) maxY = arr[i + 1];
            if (arr[i + 2] > maxZ) maxZ = arr[i + 2];
          }
        }
      }
    }

    const dx = Number((maxX - minX).toFixed(3));
    const dy = Number((maxY - minY).toFixed(3));
    const dz = Number((maxZ - minZ).toFixed(3));

    rows.push({
      file,
      kb: Number((stat.size / 1024).toFixed(2)),
      triangles,
      draco: hasDracoRaw,
      webp: hasWebpRaw,
      nodes,
      meshes,
      materials,
      textures,
      bbox: { min: [minX, minY, minZ].map((v) => Number(v.toFixed(3))), max: [maxX, maxY, maxZ].map((v) => Number(v.toFixed(3))) },
      dimensionsMeters: { widthX: dx, heightY: dy, lengthZ: dz },
    });
  }

  console.log(JSON.stringify({ directory: TARGET_DIR, count: rows.length, models: rows }, null, 2));
}

inspectAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
