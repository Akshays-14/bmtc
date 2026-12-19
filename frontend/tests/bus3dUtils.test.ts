import assert from "node:assert/strict";
import test from "node:test";
import classifierFixtures from "../../shared/classifier_fixtures.json" with { type: "json" };
import i18nData from "../../shared/i18n.json" with { type: "json" };
import {
  formatPlateText,
  getLodLevel,
  LabelAtlasLRUCache,
  resolveDestinationLabel,
  resolveModelId,
  resolveModelWithEvidence,
  select3DBusesWithCap,
  shortestAngleDeltaDeg,
  smoothBearingDeg,
  splitBoardSurfaceQuads,
  splitPlateSurfaceQuads,
} from "../src/map/bus3dUtils.ts";
import { classifyBusRecord } from "../src/types/bus.ts";
import { buildPlanBoardableMap, evaluateFocusBus, evaluatePlanDelayAndRerank } from "../src/map/focusFilter.ts";
import { buildBasemapTextField, isSwitchableBasemapLabelLayer } from "../src/map/mapLanguage.ts";
import { getEnable3dBuses, getTheme, setEnable3dBuses, setTheme } from "../src/state/storage.ts";

test("shortest-arc bearing smoothing wraps cleanly across north (350 <-> 10)", () => {
  assert.equal(shortestAngleDeltaDeg(350, 10), 20);
  assert.equal(shortestAngleDeltaDeg(10, 350), -20);
  assert.equal(smoothBearingDeg(350, 10, 0.5), 0);
  assert.equal(smoothBearingDeg(10, 350, 0.5), 0);
});

test("model mapping uses Re:Claim 6-model registration-series rules and 4699/4700 boundary", () => {
  const avail = new Set(["ordinary-bs4", "sarige-bs6", "vajra-volvo", "vayuvajra-ev", "tata-ev", "astra-switch"]);
  // KA01AU/AR/AQ and AC KA51AK -> vayuvajra-ev
  assert.equal(resolveModelId({ vehicle_no: "KA01AU0011", bus_type: "ordinary" }, avail), "vayuvajra-ev");
  assert.equal(resolveModelId({ vehicle_no: "KA01AR3914", bus_type: "vayu_vajra" }, avail), "vayuvajra-ev");
  assert.equal(resolveModelId({ vehicle_no: "KA01AQ9974", bus_type: "vayu_vajra", ac: true }, avail), "vayuvajra-ev");
  assert.equal(resolveModelId({ vehicle_no: "KA51AK0583", bus_type: "vajra", ac: true }, avail), "vayuvajra-ev");
  // KA51AH -> astra-switch
  assert.equal(resolveModelId({ vehicle_no: "KA51AH1234", bus_type: "ordinary" }, avail), "astra-switch");
  // Non-AC KA51AK/AJ/AL -> tata-ev
  assert.equal(resolveModelId({ vehicle_no: "KA51AK0583", bus_type: "ordinary", ac: false }, avail), "tata-ev");
  assert.equal(resolveModelId({ vehicle_no: "KA51AJ8594", bus_type: "ordinary", ac: false }, avail), "tata-ev");
  assert.equal(resolveModelId({ vehicle_no: "KA51AL0042", bus_type: "ordinary", ac: false }, avail), "tata-ev");
  // Other AC -> vajra-volvo
  assert.equal(resolveModelId({ vehicle_no: "KA01F2", bus_type: "vajra", ac: true }, avail), "vajra-volvo");
  assert.equal(resolveModelId({ vehicle_no: "KA42F9999", bus_type: "ordinary", ac: true }, avail), "vajra-volvo");
  // KA53F and KA57F >= 4700 -> sarige-bs6; 4699 and KA01F -> ordinary-bs4
  assert.equal(resolveModelId({ vehicle_no: "KA53F0412", bus_type: "ordinary" }, avail), "sarige-bs6");
  assert.equal(resolveModelId({ vehicle_no: "KA57F4700", bus_type: "ordinary" }, avail), "sarige-bs6");
  assert.equal(resolveModelId({ vehicle_no: "KA57F4699", bus_type: "ordinary" }, avail), "ordinary-bs4");
  assert.equal(resolveModelId({ vehicle_no: "KA01F1234", bus_type: "ordinary" }, avail), "ordinary-bs4");
  // Any other non-AC registration -> sarige-bs6 (Illustrative)
  assert.equal(resolveModelId({ vehicle_no: "KA42F1001", bus_type: "ordinary" }, avail), "sarige-bs6");
  assert.equal(resolveModelWithEvidence({ vehicle_no: "KA42F1001", bus_type: "ordinary" }, avail).verified, false);
  // Unparsable: AC -> vajra-volvo, else sarige-bs6
  assert.equal(resolveModelId({ vehicle_no: "UNKNOWN", bus_type: "ordinary", ac: true }, avail), "vajra-volvo");
  assert.equal(resolveModelId({ vehicle_no: "UNKNOWN", bus_type: "ordinary", ac: false }, avail), "sarige-bs6");
  assert.equal(resolveModelId({ vehicle_no: "KA51EV01", bus_type: "electric" }, avail), "tata-ev");
});

test("shared classifier_fixtures parity across TS classifier + model resolver", () => {
  const avail = new Set(["ordinary-bs4", "sarige-bs6", "vajra-volvo", "vayuvajra-ev", "tata-ev", "astra-switch"]);
  for (const fx of classifierFixtures as Array<{
    name: string;
    registration: string;
    flags: string;
    info: Record<string, unknown> | null;
    expected: Record<string, unknown>;
  }>) {
    const c = classifyBusRecord(fx.registration, fx.flags, fx.info);
    assert.equal(c.service_family, fx.expected.service_family, fx.name);
    assert.equal(c.ac, fx.expected.ac, fx.name);
    assert.equal(c.status, fx.expected.status, fx.name);
    assert.equal(c.powertrain, fx.expected.powertrain, fx.name);
    assert.equal(c.low_floor, fx.expected.low_floor, fx.name);
    assert.equal(c.type_key, fx.expected.type_key, fx.name);
    assert.equal(c.raw_flags, fx.expected.raw_flags, fx.name);
    assert.equal(c.plate_formatted, fx.expected.plate_formatted, fx.name);
    const m = resolveModelWithEvidence(
      { vehicle_no: fx.registration, bus_type: c.bus_type, ac: c.ac, raw_flags: c.raw_flags },
      avail,
    );
    assert.equal(m.modelId, fx.expected.model, fx.name);
    assert.equal(m.verified, fx.expected.model_verified, fx.name);
  }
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

test("focusFilter selects route buses and only upstream <=30m boardable buses for plans", () => {
  const b1 = { vehicle_no: "KA57F1", route_id: "R500", route_no: "500-CA", direction_id: 0, lat: 12.95, lon: 77.6, bus_type: "ordinary" as const, tags: [], updated_at: "" };
  const b2 = { vehicle_no: "KA57F2", route_id: "R500", route_no: "500-CA", direction_id: 1, lat: 12.96, lon: 77.61, bus_type: "ordinary" as const, tags: [], updated_at: "" };
  const bOther = { vehicle_no: "KA01F9", route_id: "R335", route_no: "335-E", direction_id: 0, lat: 12.96, lon: 77.61, bus_type: "ordinary" as const, tags: [], updated_at: "" };

  const routeFocus = { kind: "route" as const, routeId: "R500", routeNo: "500-CA", directionId: null, showAllBuses: false };
  assert.equal(evaluateFocusBus(b1, routeFocus).dim, false);
  assert.equal(evaluateFocusBus(b2, routeFocus).dim, false);
  assert.equal(evaluateFocusBus(bOther, routeFocus).dim, true);
  assert.equal(evaluateFocusBus(bOther, { ...routeFocus, showAllBuses: true }).dim, false);

  const leg = {
    route_id: "R500",
    route_no: "500-CA",
    route_long_name: "Hebbal - Silk Board",
    direction_id: 0,
    bus_type: "ordinary" as const,
    board_stop: { stop_id: "S_BOARD", stop_code: "", stop_name: "Hebbal", lat: 13.0, lon: 77.59 },
    alight_stop: { stop_id: "S_ALIGHT", stop_code: "", stop_name: "Silk Board", lat: 12.91, lon: 77.62 },
    num_stops: 10,
    depart_time: "10:00",
    arrive_time: "10:40",
    duration_min: 40,
    fare: { price: 30, currency: "INR", route_id: "R500", source: "fare_rules", approximate: false },
    live_eta: null,
    coordinates: [[77.59, 13.0], [77.62, 12.91]] as [number, number][],
  };

  const boardable = buildPlanBoardableMap(
    leg,
    {
      stop: leg.board_stop,
      routes: [],
      stale: false,
      age_seconds: 5,
      arrivals: [
        { route_id: "R500", route_no: "500-CA", route_long_name: "", direction_id: 0, headsign: "", trip_id: "T1", eta_seconds: 240, eta_label: "LIVE", vehicle_no: "KA57F1", bus_type: "ordinary" },
        { route_id: "R500", route_no: "500-CA", route_long_name: "", direction_id: 0, headsign: "", trip_id: "T2", eta_seconds: 2400, eta_label: "LIVE", vehicle_no: "KA57F_TOO_FAR", bus_type: "ordinary" },
      ],
    },
    null,
    [b1, b2, bOther],
    1800,
  );
  assert.equal(boardable.KA57F1.isNext, true);
  assert.equal(boardable.KA57F1.etaLabel, "4 min");
  assert.equal(boardable.KA57F_TOO_FAR, undefined);
  assert.equal(boardable.KA57F2, undefined);

  const planFocus = { kind: "plan" as const, option: { transfers: 0, depart_time: "10:00", arrive_time: "10:40", duration_min: 40, walk_m: 0, origin_walk_m: 0, transfer_walk_m: 0, dest_walk_m: 0, fare: { price: 30, currency: "INR", approximate: false }, legs: [leg] }, activeLegIdx: 0, boardableByVeh: boardable, showAllBuses: false };
  assert.equal(evaluateFocusBus(b1, planFocus).isNextBoardable, true);
  assert.equal(evaluateFocusBus(b1, planFocus).badgeText, "500-CA · 4 min");
  assert.equal(evaluateFocusBus(b2, planFocus).dim, true);
});

test("delay monitor triggers 'Better option now' and reranks when ETA slips >5 min", () => {
  const optSlow: any = {
    transfers: 0,
    depart_time: "10:00",
    arrive_time: "10:30",
    duration_min: 30,
    walk_m: 0,
    origin_walk_m: 0,
    transfer_walk_m: 0,
    dest_walk_m: 0,
    fare: { price: 25, currency: "INR", approximate: false },
    legs: [{ route_no: "500-CA", live_eta: { vehicle_no: "KA01F1", eta_seconds: 600, eta_label: "LIVE" } }],
  };
  const optAlt: any = {
    ...optSlow,
    duration_min: 34,
    legs: [{ route_no: "500-D", live_eta: { vehicle_no: "KA01F2", eta_seconds: 240, eta_label: "LIVE" } }],
  };
  // Slip from baseline 180s to 600s (+420s > 300s threshold) -> optSlow becomes 37 min -> optAlt wins
  const out = evaluatePlanDelayAndRerank([optSlow, optAlt], 180, 600, 300);
  assert.ok(out.betterOptionBanner && out.betterOptionBanner.includes("Better option now"));
  assert.equal(out.options[0].legs[0].route_no, "500-D");
});

test("defaults to light theme regardless of OS dark preference and 3D buses enabled", () => {
  const store = new Map<string, string>();
  const prevLS = (globalThis as Record<string, unknown>).localStorage;
  const prevWin = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  };
  (globalThis as Record<string, unknown>).window = {
    matchMedia: () => ({ matches: true }),
  };
  try {
    assert.equal(getTheme(), "light");
    assert.equal(getEnable3dBuses(), true);
    setTheme("dark");
    setEnable3dBuses(false);
    assert.equal(getTheme(), "dark");
    assert.equal(getEnable3dBuses(), false);
  } finally {
    (globalThis as Record<string, unknown>).localStorage = prevLS;
    (globalThis as Record<string, unknown>).window = prevWin;
  }
});

test("Kannada map label switching updates place/road/POI/water layers and preserves shields", () => {
  const origExpr = ["case", ["has", "name:nonlatin"], ["concat", ["get", "name:latin"], "\n", ["get", "name:nonlatin"]], ["coalesce", ["get", "name_en"], ["get", "name"]]];
  assert.equal(isSwitchableBasemapLabelLayer("label_city", "symbol", "place", origExpr), true);
  assert.equal(isSwitchableBasemapLabelLayer("highway-name-major", "symbol", "transportation_name", origExpr), true);
  assert.equal(isSwitchableBasemapLabelLayer("water_name_point_label", "symbol", "water_name", origExpr), true);
  assert.equal(isSwitchableBasemapLabelLayer("poi_transit", "symbol", "poi", origExpr), true);
  assert.equal(isSwitchableBasemapLabelLayer("highway-shield-non-us", "symbol", "transportation_name", ["to-string", ["get", "ref"]]), false);
  assert.equal(isSwitchableBasemapLabelLayer("stops-labels", "symbol", undefined, ["get", "name"]), false);

  assert.deepEqual(buildBasemapTextField("kn", origExpr), ["coalesce", ["get", "name:kn"], ["get", "name"]]);
  assert.deepEqual(buildBasemapTextField("en", origExpr), origExpr);
});
