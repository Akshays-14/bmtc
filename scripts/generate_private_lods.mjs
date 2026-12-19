/**
 * Generate simplified LOD1 (~18-25% tris) and LOD2 (~4-5% tris) GLBs from
 * untouched private models into gitignored frontend/public/assets/models-private-lod/.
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

const SRC_DIR = path.join(ROOT, "frontend", "public", "assets", "models-private");
const OUT_DIR = path.join(ROOT, "frontend", "public", "assets", "models-private-lod");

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
    const isInterior = nName.includes("interior");
    const isWheel = nName.includes("wheel");
    if (isInterior || (dropWheels && isWheel)) {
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
      // Untextured solids carry dummy TEXCOORD_0 seams that prevent welding
      if (!isBoard && !mat?.getBaseColorTexture()) {
        p.setAttribute("TEXCOORD_0", null);
      }
      if (dropAllNormals && !isBoard) {
        p.setAttribute("NORMAL", null);
      }
    }
  }
}

async function run() {
  if (!fs.existsSync(SRC_DIR)) {
    console.error("Source models-private dir not found:", SRC_DIR);
    process.exit(1);
  }
  await MeshoptSimplifier.ready;
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({
      "draco3d.decoder": await draco3d.createDecoderModule(),
      "draco3d.encoder": await draco3d.createEncoderModule(),
    });

  const srcManifestPath = path.join(SRC_DIR, "models.json");
  const srcManifest = JSON.parse(fs.readFileSync(srcManifestPath, "utf-8"));
  const entries = [];

  for (const entry of srcManifest.models) {
    const srcFile = path.join(SRC_DIR, entry.file);
    const baseTris = Number(entry.triangles || 0);

    // LOD1: ~16-24% triangles, no interior, keeps wheels + body + glass + boards
    const doc1 = await io.read(srcFile);
    stripRedundantAttributes(doc1, { dropWheels: false, dropSmallDecals: false });
    await doc1.transform(
      weld({ tolerance: 0.004, overwrite: false }),
      simplify({ simplifier: MeshoptSimplifier, ratio: 0.24, error: 0.25, lockBorder: false }),
      dedup(),
      prune(),
    );
    const lod1File = `${entry.id}_lod1.glb`;
    await io.write(path.join(OUT_DIR, lod1File), doc1);
    const lod1Bytes = fs.statSync(path.join(OUT_DIR, lod1File)).size;
    const lod1Tris = countDocTriangles(doc1);

    // LOD2: ~3-5% triangles, no interior, no wheels, no tiny trim, no boards/plates
    const doc2 = await io.read(srcFile);
    stripRedundantAttributes(doc2, { dropWheels: true, dropSmallDecals: true, dropAllNormals: true, dropTinyTrim: true });
    await doc2.transform(
      weld({ tolerance: 0.02, overwrite: false }),
      simplify({ simplifier: MeshoptSimplifier, ratio: 0.075, error: 0.85, lockBorder: false }),
      dedup(),
      prune(),
    );
    const lod2File = `${entry.id}_lod2.glb`;
    await io.write(path.join(OUT_DIR, lod2File), doc2);
    const lod2Bytes = fs.statSync(path.join(OUT_DIR, lod2File)).size;
    const lod2Tris = countDocTriangles(doc2);

    // Verify boards survived in LOD1
    let lod1Boards = 0;
    for (const m of doc1.getRoot().listMeshes()) {
      for (const p of m.listPrimitives()) {
        const mn = (p.getMaterial()?.getName() || "").toLowerCase();
        if (mn.endsWith("_board") || mn.endsWith("_sideled")) lod1Boards += 1;
      }
    }

    entries.push({
      id: entry.id,
      lod0File: entry.file,
      lod0Triangles: baseTris,
      lod1File,
      lod1Triangles: lod1Tris,
      lod1Bytes,
      lod1Pct: baseTris ? Number(((lod1Tris / baseTris) * 100).toFixed(1)) : 0,
      lod2File,
      lod2Triangles: lod2Tris,
      lod2Bytes,
      lod2Pct: baseTris ? Number(((lod2Tris / baseTris) * 100).toFixed(1)) : 0,
    });
    console.log(
      `[LOD] ${entry.id}: LOD0=${baseTris} -> LOD1=${lod1Tris} (${((lod1Tris / baseTris) * 100).toFixed(1)}%, ${(lod1Bytes / 1024).toFixed(1)} KB, boards=${lod1Boards}) -> LOD2=${lod2Tris} (${((lod2Tris / baseTris) * 100).toFixed(1)}%, ${(lod2Bytes / 1024).toFixed(1)} KB)`,
    );
  }

  fs.writeFileSync(
    path.join(OUT_DIR, "models.json"),
    JSON.stringify({ version: "private-lod-1", generatedAt: new Date().toISOString(), models: entries }, null, 2),
    "utf-8",
  );
  console.log("[LOD] Wrote", path.join(OUT_DIR, "models.json"));
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
