import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { scanForPrivateAssets } from "../../scripts/check_no_private_assets.mjs";

test("check_no_private_assets blocks VITE_MODEL_SET=private and private GLBs in dist", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bmtc-sec-"));
  const cleanDist = path.join(tmpRoot, "clean-dist");
  fs.mkdirSync(path.join(cleanDist, "assets", "models-original"), { recursive: true });
  fs.writeFileSync(path.join(cleanDist, "assets", "models-original", "city-ordinary.glb"), "ok");

  assert.equal(scanForPrivateAssets({ envModelSet: "original", distDir: cleanDist }).ok, true);

  const envFail = scanForPrivateAssets({ envModelSet: "private", distDir: cleanDist });
  assert.equal(envFail.ok, false);
  assert.match(envFail.errors[0], /VITE_MODEL_SET="private"/);

  const leakyDist = path.join(tmpRoot, "leaky-dist");
  fs.mkdirSync(path.join(leakyDist, "assets", "models-private"), { recursive: true });
  fs.writeFileSync(path.join(leakyDist, "assets", "models-private", "ordinary-bs4.glb"), "leak");

  const dirFail = scanForPrivateAssets({ envModelSet: "original", distDir: leakyDist });
  assert.equal(dirFail.ok, false);
  assert.ok(dirFail.errors.length >= 2);

  const lodDist = path.join(tmpRoot, "lod-leaky-dist");
  fs.mkdirSync(path.join(lodDist, "assets", "models-private-lod"), { recursive: true });
  fs.writeFileSync(path.join(lodDist, "assets", "models-private-lod", "ordinary-bs4_lod1.glb"), "leak");
  const lodFail = scanForPrivateAssets({ envModelSet: "original", distDir: lodDist });
  assert.equal(lodFail.ok, false);
  assert.ok(lodFail.errors.some((e) => e.includes("models-private-lod")));

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
