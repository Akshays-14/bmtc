import assert from "node:assert/strict";
import test from "node:test";
import i18nData from "../../shared/i18n.json" with { type: "json" };
import {
  formatPlateText,
  getLodLevel,
  LabelAtlasLRUCache,
  resolveDestinationLabel,
  resolveModelId,
  select3DBusesWithCap,
  shortestAngleDeltaDeg,
  smoothBearingDeg,
  splitBoardSurfaceQuads,
  splitPlateSurfaceQuads,
  stableHashU32,
} from "../src/map/bus3dUtils.ts";

test("shortest-arc bearing smoothing wraps cleanly across north (350 <-> 10)", () => {
  assert.equal(shortestAngleDeltaDeg(350, 10), 20);
  assert.equal(shortestAngleDeltaDeg(10, 350), -20);
  assert.equal(smoothBearingDeg(350, 10, 0.5), 0);
  assert.equal(smoothBearingDeg(10, 350, 0.5), 0);
});

test("model mapping supports original set and deterministic private hash pools", () => {
  const origAvail = new Set(["city-ordinary", "city-lowfloor", "ac-coach", "airport-ev", "ev-12m"]);
  assert.equal(resolveModelId({ vehicle_no: "KA57F5808", bus_type: "ordinary" }, origAvail, "original"), "city-ordinary");
  assert.equal(resolveModelId({ vehicle_no: "KA57F5808", bus_type: "vajra" }, origAvail, "original"), "ac-coach");
  assert.equal(resolveModelId({ vehicle_no: "KA57F5808", bus_type: "vayu_vajra" }, origAvail, "original"), "airport-ev");
  assert.equal(resolveModelId({ vehicle_no: "KA57F5808", bus_type: "low_floor" }, origAvail, "original"), "city-lowfloor");
  assert.equal(resolveModelId({ vehicle_no: "KA57F5808", bus_type: "electric" }, origAvail, "original"), "ev-12m");
  assert.equal(resolveModelId({ vehicle_no: "KA57F5808", bus_type: "unknown", model_id: "missing-pack" }, origAvail, "original"), "city-ordinary");

  const privAvail = new Set(["ordinary-bs4", "sarige-bs6", "vajra-volvo", "vayuvajra-ev", "tata-ev", "astra-switch"]);
  const pOrd1 = resolveModelId({ vehicle_no: "KA57F5808", bus_type: "ordinary" }, privAvail, "private");
  const pOrd2 = resolveModelId({ vehicle_no: "KA57F5808", bus_type: "ordinary" }, privAvail, "private");
  assert.equal(pOrd1, pOrd2);
  assert.equal(pOrd1 === "ordinary-bs4" || pOrd1 === "sarige-bs6", true);
  assert.equal(resolveModelId({ vehicle_no: "KA01F1", bus_type: "feeder" }, privAvail, "private"), "sarige-bs6");
  assert.equal(resolveModelId({ vehicle_no: "KA01F2", bus_type: "vajra" }, privAvail, "private"), "vajra-volvo");
  assert.equal(resolveModelId({ vehicle_no: "KA01F3", bus_type: "vayu_vajra" }, privAvail, "private"), "vayuvajra-ev");
  const pEv = resolveModelId({ vehicle_no: "KA51EV01", bus_type: "electric" }, privAvail, "private");
  assert.equal(pEv === "tata-ev" || pEv === "astra-switch", true);
  assert.equal(stableHashU32("KA57F5808"), stableHashU32("KA57F5808"));
});

test("splitBoardSurfaceQuads and splitPlateSurfaceQuads separate unified meshes cleanly", () => {
  // 3 board quads: front (z=+5), rear (z=-5), side (x=+1.3, z=0)
  const positions = new Float32Array([
    -0.5, 2, 5, 0.5, 2, 5, 0.5, 2.5, 5,
    -0.5, 2, -5, 0.5, 2, -5, 0.5, 2.5, -5,
    1.3, 1.5, -0.5, 1.3, 1.5, 0.5, 1.3, 2, 0.5,
  ]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 0, 1, 0, 1, 1, 0, 0, 1, 0, 1, 1]);
  const splitB = splitBoardSurfaceQuads({ positions, uvs });
  assert.equal(splitB.front?.positions.length, 9);
  assert.equal(splitB.rear?.positions.length, 9);
  assert.equal(splitB.side?.positions.length, 9);

  // 2 plate quads: front (z=+5), rear (z=-5)
  const platePos = new Float32Array([
    -0.2, 0.5, 5, 0.2, 0.5, 5, 0.2, 0.7, 5,
    -0.2, 0.5, -5, 0.2, 0.5, -5, 0.2, 0.7, -5,
  ]);
  const splitP = splitPlateSurfaceQuads({ positions: platePos });
  assert.equal(splitP.front?.positions.length, 9);
  assert.equal(splitP.rear?.positions.length, 9);
});

test("bus speed fallback string is not duplicated 'Speed N/A'", () => {
  assert.equal(i18nData.en.bus_not_available, "Not available");
});

test("LRU atlas cache reuses hot labels and evicts oldest entry on overflow", () => {
  const lru = new LabelAtlasLRUCache(2);
  const a = lru.acquire("board:500-CA|Silk Board", "board", "500-CA", "Silk Board");
  assert.equal(a.needsDraw, true);
  assert.equal(a.entry.cellIndex, 0);

  const b = lru.acquire("board:335-E|Kadugodi", "board", "335-E", "Kadugodi");
  assert.equal(b.entry.cellIndex, 1);

  // Touch 'a' so 'b' becomes LRU
  const aHit = lru.acquire("board:500-CA|Silk Board", "board", "500-CA", "Silk Board");
  assert.equal(aHit.needsDraw, false);

  // Inserting 'c' evicts 'b' and reuses cell 1
  const c = lru.acquire("plate:KA57F5808", "plate", "IND", "KA 57 F 5808");
  assert.equal(c.needsDraw, true);
  assert.equal(c.evictedKey, "board:335-E|Kadugodi");
  assert.equal(c.entry.cellIndex, 1);
  assert.equal(lru.peekCell("board:500-CA|Silk Board"), 0);
  assert.equal(lru.peekCell("board:335-E|Kadugodi"), null);
});

test("destination and plate formatting follow safe non-invented rules", () => {
  assert.equal(formatPlateText("KA51AK0583"), "KA 51 AK 0583");
  assert.equal(formatPlateText("KA57F5808"), "KA 57 F 5808");
  assert.equal(formatPlateText("SYN-BUS-1"), "SYN-BUS-1");

  assert.equal(
    resolveDestinationLabel({ destination: "Silk Board", destination_kn: "ಸಿಲ್ಕ್ ಬೋರ್ಡ್" }, "kn"),
    "ಸಿಲ್ಕ್ ಬೋರ್ಡ್",
  );
  assert.equal(
    resolveDestinationLabel({ destination: "Silk Board", destination_kn: null }, "kn"),
    "Silk Board",
  );
  assert.equal(resolveDestinationLabel({}, "en"), "Not available");
});

test("LOD thresholds and 400-bus cap keep center + selected buses as 3D", () => {
  assert.equal(getLodLevel(14.9), "dots");
  assert.equal(getLodLevel(15.0), "low");
  assert.equal(getLodLevel(16.4), "low");
  assert.equal(getLodLevel(16.5), "boards");
  assert.equal(getLodLevel(17.4), "boards");
  assert.equal(getLodLevel(17.5), "plates");

  const buses = [
    { vehicle_no: "FAR_SEL", lat: 13.2, lon: 77.9 },
    { vehicle_no: "NEAR_1", lat: 12.9717, lon: 77.5947 },
    { vehicle_no: "MID_2", lat: 12.98, lon: 77.6 },
    { vehicle_no: "FAR_3", lat: 13.1, lon: 77.8 },
  ];
  const res = select3DBusesWithCap(buses, 77.5946, 12.9716, 2, "FAR_SEL");
  assert.deepEqual(res.buses3d.map((b) => b.vehicle_no), ["FAR_SEL", "NEAR_1"]);
  assert.equal(res.dotFallbackVehicleNos.has("MID_2"), true);
  assert.equal(res.dotFallbackVehicleNos.has("FAR_3"), true);
});
