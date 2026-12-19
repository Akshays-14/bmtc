/**
 * Safety gate: fail production builds / Docker images if VITE_MODEL_SET=private
 * or if any private 3D model files appear in build output (dist/) or Docker context.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PRIVATE_MODEL_FILES = new Set([
  "ordinary-bs4.glb",
  "sarige-bs6.glb",
  "vajra-volvo.glb",
  "vayuvajra-ev.glb",
  "tata-ev.glb",
  "astra-switch.glb",
]);

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push({ full, name: entry.name, isDir: true });
      walkFiles(full, out);
    } else {
      out.push({ full, name: entry.name, isDir: false });
    }
  }
  return out;
}

export function scanForPrivateAssets({
  envModelSet = process.env.VITE_MODEL_SET || "original",
  distDir = null,
  contextDir = null,
} = {}) {
  const errors = [];
  if (String(envModelSet).trim().toLowerCase() === "private") {
    errors.push(
      'Forbidden VITE_MODEL_SET="private" during production build. Private models are strictly for local testing.',
    );
  }

  for (const [label, targetDir] of [
    ["dist", distDir],
    ["docker-context", contextDir],
  ]) {
    if (!targetDir || !fs.existsSync(targetDir)) continue;
    for (const item of walkFiles(targetDir)) {
      const lower = item.name.toLowerCase();
      if (item.isDir && (lower === "models-private" || lower === "models-private-lod")) {
        errors.push(`Forbidden private directory in ${label}: ${item.full}`);
      } else if (!item.isDir && (PRIVATE_MODEL_FILES.has(lower) || lower.includes("_lod"))) {
        errors.push(`Forbidden private GLB in ${label}: ${item.full}`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function main() {
  const args = process.argv.slice(2);
  let distDir = null;
  let contextDir = null;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--prebuild") {
      // Checks envModelSet only
    } else if (a === "--check-context" && args[i + 1]) {
      contextDir = path.resolve(args[++i]);
    } else if (!a.startsWith("-")) {
      distDir = path.resolve(a);
    }
  }

  const res = scanForPrivateAssets({
    envModelSet: process.env.VITE_MODEL_SET || "original",
    distDir,
    contextDir,
  });

  if (!res.ok) {
    console.error("SECURITY / LICENSE GATE FAILED:");
    for (const err of res.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log("[check_no_private_assets] OK: zero private models detected.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
