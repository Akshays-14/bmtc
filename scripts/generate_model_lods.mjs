/**
 * Generate simplified LOD1 (~16-20% tris) and LOD2 (~4-5% tris) GLBs from
 * Re:Claim GLB models in frontend/public/assets/models/ into frontend/public/assets/models/lod/.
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
const { dedup, prune, simplify, weld } = requireFromFrontend("@gltf-transform/functions");
const { MeshoptSimplifier } = requireFromFrontend("meshoptimizer");
const draco3d = requireFromFrontend("draco3dgltf");

const MODELS_DIR = path.join(ROOT, "frontend", "public", "assets", "models");
const OUT_DIR = path.join(MODELS_DIR, "lod");

function countDocTriangles(doc) {
  let tris = 0;
  for (const m of doc.getRoot().listMeshes()) {
    for (const p of m.listPrimitives()) {
      const idx = p.getIndices();
      const pos = p.getAttribute("POSITION");
      tris += idx ? Math.floor(idx.getCount() / 3) : pos ? Math.floor(pos.getCount() / 3) : 0;
    }
  }
  return tris;
}

function stripRedundantAttributes(doc, { dropAllNormals = false, dropSmallDecals = false, dropWheels = false, dropTinyTrim = false }) {
  const root = doc.getRoot();
  for (const node of [...root.listNodes()]) {
    const nName = (node.getName() || "").toLowerCase();
    if (nName.includes("interior") || (dropWheels && nName.includes("wheel"))) {
      node.setMesh(null);
      node.dispose();
    }
  }
  for (const mesh of [...root.listMeshes()]) {
    const mName = (mesh.getName() || "").toLowerCase();
    if (mName.includes("interior") || (dropWheels && mName.includes("wheel"))) {
      mesh.dispose();
      continue;
    }
    for (const p of [...mesh.listPrimitives()]) {
      const mat = p.getMaterial();
      const mn = (mat?.getName() || "").toLowerCase();
      const isBoard = mn.endsWith("_board") || mn.endsWith("_sideled") || mn.endsWith("_boardin") || mn.endsWith("_plate");
      if (dropSmallDecals && isBoard) {
        p.dispose();
        continue;
      }
      if (dropTinyTrim && (mn.includes("chassis") || mn.includes("rubber") || mn.includes("plastic") || mn.includes("chrome") || mn.includes("lens_") || mn.includes("poles") || mn.includes("seat"))) {
        p.dispose();
        continue;
      }
      if (!isBoard && !mat?.getBaseColorTexture()) p.setAttribute("TEXCOORD_0", null);
      if (dropAllNormals && !isBoard) p.setAttribute("NORMAL", null);
    }
  }
}

async function run() {
  await MeshoptSimplifier.ready;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({
      "draco3d.decoder": await draco3d.createDecoderModule(),
      "draco3d.encoder": await draco3d.createEncoderModule(),
    });
  const manifestPath = path.join(MODELS_DIR, "models.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
  for (const entry of manifest.models) {
    const srcFile = path.join(MODELS_DIR, entry.file);
    const doc1 = await io.read(srcFile);
    stripRedundantAttributes(doc1, { dropWheels: false, dropSmallDecals: false });
    await doc1.transform(weld({ tolerance: 0.004, overwrite: false }), simplify({ simplifier: MeshoptSimplifier, ratio: 0.24, error: 0.25, lockBorder: false }), dedup(), prune());
    const lod1File = `lod/${entry.id}_lod1.glb`;
    await io.write(path.join(MODELS_DIR, lod1File), doc1);
    entry.lod1File = lod1File;
    entry.lod1Bytes = fs.statSync(path.join(MODELS_DIR, lod1File)).size;
    entry.lod1Triangles = countDocTriangles(doc1);

    const doc2 = await io.read(srcFile);
    stripRedundantAttributes(doc2, { dropWheels: true, dropSmallDecals: true, dropAllNormals: true, dropTinyTrim: true });
    await doc2.transform(weld({ tolerance: 0.02, overwrite: false }), simplify({ simplifier: MeshoptSimplifier, ratio: 0.075, error: 0.85, lockBorder: false }), dedup(), prune());
    const lod2File = `lod/${entry.id}_lod2.glb`;
    await io.write(path.join(MODELS_DIR, lod2File), doc2);
    entry.lod2File = lod2File;
    entry.lod2Bytes = fs.statSync(path.join(MODELS_DIR, lod2File)).size;
    entry.lod2Triangles = countDocTriangles(doc2);
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf-8");
  console.log("Generated LODs and updated", manifestPath);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
