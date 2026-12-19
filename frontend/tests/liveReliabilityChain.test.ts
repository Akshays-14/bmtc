import test from "node:test";
import assert from "node:assert/strict";
import {
  LiveReliabilityChain,
  looksLikeRawId,
  resolveClientRouteKey,
  type SnapshotStore,
} from "../src/api/liveFallback.ts";
import type { LiveResponse } from "../src/types/api.ts";

class MemorySnapshotStore implements SnapshotStore {
  data: { savedAtMs: number; response: LiveResponse } | null = null;
  async getLatest() {
    return this.data;
  }
  async saveLatest(savedAtMs: number, response: LiveResponse) {
    this.data = { savedAtMs, response };
  }
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("client route key resolution blocks raw IDs completely", () => {
  const lookup: Record<string, [string, string]> = {
    "BMTC:9d8974baddfc": ["335-E", "KBS - Kadugodi"],
  };
  assert.equal(looksLikeRawId("BMTC:9d8974baddfc"), true);
  assert.equal(looksLikeRawId("BMTC:2a862777137d"), true);
  assert.equal(looksLikeRawId("LChTjTRr"), true);
  assert.equal(looksLikeRawId("7gb9KzNK"), true);
  assert.equal(looksLikeRawId("c:KIA-7A"), true);
  assert.equal(looksLikeRawId("B18205"), true);
  assert.equal(looksLikeRawId("Kyalasanahalli"), false);
  assert.equal(looksLikeRawId("Majestic"), false);
  assert.equal(looksLikeRawId("335-E"), false);

  assert.equal(resolveClientRouteKey("BMTC:9d8974baddfc~2", lookup, "ordinary").routeNo, "335-E");
  assert.equal(resolveClientRouteKey("c:KIA-7A", lookup, "vayu_vajra").routeNo, "KIA-7A");
  assert.equal(resolveClientRouteKey("B18205", lookup, "feeder").routeNo, "Feeder run");
  assert.equal(resolveClientRouteKey("BMTC:ffffffffffff", lookup, "ordinary").routeNo, "Route not in timetable");
});

test("4-tier live reliability chain falls back cleanly, never mixes sources, and recovers", async () => {
  let nowMs = 1_000_000;
  let mode: "all_ok" | "backend_down" | "proxy_down" | "all_down" = "all_ok";
  const store = new MemorySnapshotStore();

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/live?")) {
      if (mode === "all_ok") {
        return jsonResp({
          buses: [
            {
              vehicle_no: "KA57F1001",
              route_no: "500-CA",
              route_id: null,
              route_long_name: null,
              destination: "Hebbal",
              trip_id: null,
              direction_id: null,
              lat: 12.97,
              lon: 77.59,
              heading: 90,
              speed: 25,
              updated_at: "2026-12-18T12:00:00Z",
              fix_age_seconds: 2,
              stale_fix: false,
              bus_type: "ordinary",
              model_id: "sarige-bs6",
              tags: [],
              in_service: true,
              service_text: "Ordinary",
              depot: null,
            },
          ],
          count: 1,
          total_count: 1,
          stale: false,
          age_seconds: 2,
          source: "reclaim_live",
        });
      }
      return jsonResp({ detail: "504 timeout" }, 504);
    }

    if (url.includes("/api/live-proxy?")) {
      if (mode === "backend_down") {
        return jsonResp({
          buses: [
            {
              vehicle_no: "KA57F2002",
              route_no: "KIA-7A",
              route_id: null,
              route_long_name: null,
              destination: "Airport",
              trip_id: null,
              direction_id: null,
              lat: 12.97,
              lon: 77.59,
              heading: 0,
              speed: 40,
              updated_at: "2026-12-18T12:00:00Z",
              fix_age_seconds: 4,
              stale_fix: false,
              bus_type: "vayu_vajra",
              model_id: "vayuvajra-ev",
              tags: ["ac"],
              in_service: true,
              service_text: "Vayu Vajra",
              depot: null,
            },
          ],
          count: 1,
          total_count: 1,
          stale: false,
          age_seconds: 4,
          source: "vercel_proxy",
        });
      }
      return jsonResp({ detail: "proxy down" }, 503);
    }

    if (url.includes("/data/routes_lookup.json")) {
      return jsonResp({ "BMTC:9d8974baddfc": ["335-E", "KBS - Kadugodi"] });
    }
    if (url.includes("vehicle_positions.json")) {
      if (mode === "all_down") return jsonResp({ detail: "network err" }, 502);
      return jsonResp({
        header: { timestamp: Math.floor(nowMs / 1000) },
        entity: [
          {
            id: "KA57F3003",
            vehicle: {
              vehicle: { id: "KA57F3003" },
              trip: { routeId: "BMTC:9d8974baddfc~1" },
              position: { latitude: 12.97, longitude: 77.59, bearing: 45 },
              timestamp: Math.floor(nowMs / 1000) - 5,
            },
          },
        ],
      });
    }
    if (url.includes("vehicles_info.json")) {
      return jsonResp({ KA57F3003: { service: "Volvo" } });
    }
    return jsonResp({}, 404);
  };

  const chain = new LiveReliabilityChain({
    fetchFn: fakeFetch,
    snapshotStore: store,
    nowMsFn: () => nowMs,
    maxFailuresBeforeCooldown: 1,
    baseBackoffMs: 10_000,
  });
  const bbox: [number, number, number, number] = [77.4, 12.8, 77.8, 13.1];
  const qs = new URLSearchParams({ bbox: bbox.join(",") });

  // Tier 1 healthy
  const r1 = await chain.fetchLiveWithFallback(bbox, qs, "https://backend.example");
  assert.equal(r1.activeTier, "backend_api");
  assert.equal(r1.backendDown, false);
  assert.equal(r1.response.buses[0].vehicle_no, "KA57F1001");

  // Simulate backend failing -> Tier 2 Vercel proxy
  mode = "backend_down";
  const r2 = await chain.fetchLiveWithFallback(bbox, qs, "https://backend.example");
  assert.equal(r2.activeTier, "vercel_proxy");
  assert.equal(r2.backendDown, true);
  assert.equal(r2.response.source, "vercel_proxy");
  assert.equal(r2.response.buses.length, 1);

  // Simulate proxy failing too -> Tier 3 Direct reclaim.city CORS fetch + route lookup
  mode = "proxy_down";
  const r3 = await chain.fetchLiveWithFallback(bbox, qs, "https://backend.example");
  assert.equal(r3.activeTier, "browser_direct");
  assert.equal(r3.response.source, "browser_direct");
  assert.equal(r3.response.buses[0].route_no, "335-E");

  // Simulate all live sources failing -> Tier 4 IndexedDB stale snapshot
  mode = "all_down";
  nowMs += 30_000;
  const r4 = await chain.fetchLiveWithFallback(bbox, qs, "https://backend.example");
  assert.equal(r4.activeTier, "indexeddb_cache");
  assert.equal(r4.response.stale, true);
  assert.equal(r4.response.source, "indexeddb_cache");

  // Advance past backoff cooldown and recover back to Tier 1 backend!
  mode = "all_ok";
  nowMs += 20_000;
  const r5 = await chain.fetchLiveWithFallback(bbox, qs, "https://backend.example");
  assert.equal(r5.activeTier, "backend_api");
  assert.equal(r5.backendDown, false);
});

test("resolveClientRouteKey extracts directional destination and prevents Base62 raw ID leaks", () => {
  const richLookup = {
    "BMTC:2a862777137d": [
      "280-F",
      "Hosakote Old Bus Stand ⇔ Yelahanka Old Town",
      "ಯಲಹಂಕ ಓಲ್ಡ್ ಟೌನ್ ⇔ ಹೊಸಕೋಟೆ",
      "Yelahanka Old Town",
      "ಯಲಹಂಕ ಓಲ್ಡ್ ಟೌನ್",
      "Hosakote Old Bus Stand",
      "ಹೊಸಕೋಟೆ",
    ],
  };
  const d0 = resolveClientRouteKey("BMTC:2a862777137d~0", richLookup, "ordinary");
  assert.equal(d0.routeNo, "280-F");
  assert.equal(d0.destination, "Yelahanka Old Town");
  assert.equal(d0.destinationKn, "ಯಲಹಂಕ ಓಲ್ಡ್ ಟೌನ್");

  const d1 = resolveClientRouteKey("BMTC:2a862777137d~1", richLookup, "ordinary");
  assert.equal(d1.routeNo, "280-F");
  assert.equal(d1.destination, "Hosakote Old Bus Stand");
});
