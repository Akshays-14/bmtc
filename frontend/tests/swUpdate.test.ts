import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shouldShowSwUpdateBanner } from "../src/api/swUpdate.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("SW update banner only shows once per unacknowledged build hash", () => {
  // First-ever SW install has no prior controller -> do not nag user
  assert.equal(shouldShowSwUpdateBanner("a1b2c3d4", null, false), false);
  // New waiting version with existing controller -> show prompt
  assert.equal(shouldShowSwUpdateBanner("a1b2c3d4", null, true), true);
  // User acknowledged & reloaded for a1b2c3d4 -> never loop on same version
  assert.equal(shouldShowSwUpdateBanner("a1b2c3d4", "a1b2c3d4", true), false);
  // Next deploy bumps waiting version -> shows again cleanly
  assert.equal(shouldShowSwUpdateBanner("e5f60708", "a1b2c3d4", true), true);
});

test("sw.js exposes GET_VERSION and avoids stale API caching", () => {
  const swText = fs.readFileSync(path.join(ROOT, "public", "sw.js"), "utf-8");
  assert.equal(swText.includes("GET_VERSION"), true);
  assert.equal(swText.includes("SKIP_WAITING"), true);
  assert.equal(swText.includes("/api/live/stream"), false);
  assert.equal(swText.includes('url.pathname.startsWith("/data/")'), true);
});
