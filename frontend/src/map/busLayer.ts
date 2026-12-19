import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import type { MapFilterState } from "../state/storage";
import { BUS_TYPE_META, getBusTypeColorExpression, type Bus } from "../types/bus";
import { evaluateFocusBus, type FocusModeState } from "./focusFilter";

const SOURCE_ID = "live-buses";
const CIRCLE_LAYER_ID = "live-buses-circle";
const CARTOON_LAYER_ID = "live-buses-cartoon";
const BADGE_LAYER_ID = "live-buses-badge";

let _classicMode = false;

function buildCartoonMiniBusImage(
  color: string,
  busType: string
): { width: number; height: number; data: Uint8ClampedArray } {
  const size = 48;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return { width: size, height: size, data: new Uint8ClampedArray(size * size * 4) };
  }

  ctx.clearRect(0, 0, size, size);
  // Subtle drop shadow under top-down bus
  ctx.fillStyle = "rgba(15, 23, 42, 0.28)";
  ctx.beginPath();
  ctx.roundRect(12, 6, 26, 38, 7);
  ctx.fill();

  // Main bus body pointing UP (north = heading 0 deg)
  ctx.fillStyle = color;
  ctx.strokeStyle = "#18181b";
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.roundRect(11, 4, 26, 38, 6.5);
  ctx.fill();
  ctx.stroke();

  // Roof highlight panel
  ctx.fillStyle = "rgba(255, 255, 255, 0.25)";
  ctx.beginPath();
  ctx.roundRect(15, 16, 18, 18, 4);
  ctx.fill();

  // Windshield (top = front)
  ctx.fillStyle = "#bae6fd";
  ctx.strokeStyle = "#18181b";
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.roundRect(14, 7, 20, 7, 2.5);
  ctx.fill();
  ctx.stroke();

  // Rear window strip
  ctx.fillStyle = "#0f172a";
  ctx.beginPath();
  ctx.roundRect(16, 36.5, 16, 3, 1.5);
  ctx.fill();

  // Headlights
  ctx.fillStyle = "#fef08a";
  ctx.beginPath();
  ctx.arc(14.5, 5.2, 1.8, 0, Math.PI * 2);
  ctx.arc(33.5, 5.2, 1.8, 0, Math.PI * 2);
  ctx.fill();

  // Roof AC pod or EV accent
  if (busType === "ac_volvo" || busType === "vajra" || busType === "vayu_vajra") {
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#18181b";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.roundRect(17.5, 20, 13, 10, 3);
    ctx.fill();
    ctx.stroke();
  } else if (busType === "electric") {
    ctx.fillStyle = "#fef08a";
    ctx.beginPath();
    ctx.moveTo(25.5, 19);
    ctx.lineTo(20.5, 25.5);
    ctx.lineTo(24, 25.5);
    ctx.lineTo(22.5, 31);
    ctx.lineTo(27.5, 24.5);
    ctx.lineTo(24, 24.5);
    ctx.closePath();
    ctx.fill();
  }

  const img = ctx.getImageData(0, 0, size, size);
  return { width: size, height: size, data: img.data };
}

function registerCartoonBusSprites(map: MapLibreMap): void {
  if (typeof document === "undefined") return;
  for (const [busType, meta] of Object.entries(BUS_TYPE_META)) {
    const id = `bus-cartoon-${busType}`;
    if (map.hasImage(id)) continue;
    const img = buildCartoonMiniBusImage(meta.color, busType);
    map.addImage(id, img, { pixelRatio: 2 });
  }
}

export function buildMapLibreBusFilter(
  filters: MapFilterState
): maplibregl.FilterSpecification | null {
  const clauses: unknown[] = [];

  if (filters.inServiceOnly) {
    clauses.push(["==", ["get", "in_service"], true]);
  }

  const activeTypes = filters.types.filter((t) => t && t !== "all");
  if (activeTypes.length > 0) {
    const orClauses: unknown[] = activeTypes.map((tok) => {
      if (tok === "ac") return ["==", ["get", "is_ac"], true];
      if (tok === "non_ac") return ["==", ["get", "is_ac"], false];
      if (tok === "low_floor") return ["==", ["get", "is_low_floor"], true];
      if (tok === "regular") {
        return [
          "all",
          ["==", ["get", "bus_type"], "ordinary"],
          ["!=", ["get", "service_family"], "express"],
        ];
      }
      if (tok === "express") return ["==", ["get", "type_key"], "express"];
      return ["==", ["get", "bus_type"], tok];
    });
    clauses.push(orClauses.length === 1 ? orClauses[0] : ["any", ...orClauses]);
  }

  const rq = filters.routeQuery.trim().toUpperCase();
  if (rq) {
    clauses.push([
      "!=",
      ["index-of", rq, ["upcase", ["coalesce", ["get", "route_no"], ""]]],
      -1,
    ]);
  }

  const dq = filters.depot.trim().toLowerCase();
  if (dq) {
    clauses.push([
      "==",
      ["downcase", ["coalesce", ["get", "depot"], ""]],
      dq,
    ]);
  }

  if (clauses.length === 0) return null;
  if (clauses.length === 1) return clauses[0] as maplibregl.FilterSpecification;
  return ["all", ...clauses] as maplibregl.FilterSpecification;
}

export function initBusLayer(
  map: MapLibreMap,
  onBusSelect?: (vehicleNo: string) => void
): void {
  if (map.getSource(SOURCE_ID)) return;

  registerCartoonBusSprites(map);

  map.addSource(SOURCE_ID, {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] },
  });

  map.addLayer({
    id: CIRCLE_LAYER_ID,
    type: "circle",
    source: SOURCE_ID,
    filter: ["!=", ["boolean", ["get", "focus_dim"], false], true],
    paint: {
      "circle-radius": [
        "interpolate",
        ["linear"],
        ["zoom"],
        10,
        4,
        13,
        11,
        16,
        ["case", ["boolean", ["get", "rendered_3d"], false], 18, 12],
      ],
      "circle-color": [
        "case",
        ["!=", ["coalesce", ["get", "focus_color"], ""], ""],
        ["get", "focus_color"],
        getBusTypeColorExpression(),
      ] as unknown as maplibregl.ExpressionSpecification,
      "circle-stroke-color": [
        "case",
        ["boolean", ["get", "selected"], false],
        "#f97316",
        ["boolean", ["get", "focus_next"], false],
        "#f97316",
        ["boolean", ["get", "stale_fix"], false],
        "#94a3b8",
        "#18181b",
      ],
      "circle-stroke-width": [
        "interpolate",
        ["linear"],
        ["zoom"],
        10,
        ["case", ["any", ["boolean", ["get", "selected"], false], ["boolean", ["get", "focus_next"], false]], 3, 1.4],
        14,
        ["case", ["any", ["boolean", ["get", "selected"], false], ["boolean", ["get", "focus_next"], false]], 4, 2],
      ],
      "circle-stroke-opacity": [
        "step",
        ["zoom"],
        [
          "case",
          ["boolean", ["get", "focus_dim"], false],
          0.12,
          ["boolean", ["get", "selected"], false],
          1.0,
          1.0,
        ],
        12,
        ["case", ["boolean", ["get", "selected"], false], 1.0, 0.01],
      ],
      "circle-opacity": [
        "step",
        ["zoom"],
        [
          "case",
          ["boolean", ["get", "focus_dim"], false],
          0.12,
          ["boolean", ["get", "stale_fix"], false],
          0.42,
          0.94,
        ],
        12,
        0.01,
      ],
    },
  });

  map.addLayer({
    id: CARTOON_LAYER_ID,
    type: "symbol",
    source: SOURCE_ID,
    minzoom: 12,
    layout: {
      visibility: _classicMode ? "none" : "visible",
      "icon-image": ["concat", "bus-cartoon-", ["get", "bus_type"]],
      "icon-rotate": ["get", "heading"],
      "icon-rotation-alignment": "map",
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
      "icon-size": [
        "interpolate",
        ["linear"],
        ["zoom"],
        12,
        ["case", ["boolean", ["get", "focus_next"], false], 0.85, 0.65],
        14.8,
        ["case", ["boolean", ["get", "focus_next"], false], 1.15, 0.92],
      ],
    },
    filter: [
      "all",
      ["!=", ["boolean", ["get", "rendered_3d"], false], true],
      ["!=", ["boolean", ["get", "focus_dim"], false], true],
    ],
    paint: {
      "icon-opacity": [
        "case",
        ["boolean", ["get", "focus_dim"], false],
        0.1,
        ["boolean", ["get", "stale_fix"], false],
        0.45,
        0.98,
      ],
    },
  });

  map.addLayer({
    id: BADGE_LAYER_ID,
    type: "symbol",
    source: SOURCE_ID,
    minzoom: 13.5,
    maxzoom: 17.2,
    filter: [
      "all",
      ["!=", ["coalesce", ["get", "badge_label"], ["get", "route_no"], ""], ""],
      ["!=", ["boolean", ["get", "focus_dim"], false], true],
    ],
    layout: {
      visibility: _classicMode ? "none" : "visible",
      "text-field": ["coalesce", ["get", "badge_label"], ["get", "route_no"]],
      "text-size": ["interpolate", ["linear"], ["zoom"], 13.5, 10, 16.5, 11.5],
      "text-offset": [0, -1.65],
      "text-allow-overlap": false,
      "text-padding": 4,
      "symbol-sort-key": [
        "case",
        ["boolean", ["get", "selected"], false],
        0,
        1,
      ],
    },
    paint: {
      "text-color": "#ffffff",
      "text-halo-color": "#18181b",
      "text-halo-width": 2.4,
    },
  });

  if (onBusSelect) {
    let lastHandledTs = -1;
    const handleLayerClick = (e: maplibregl.MapLayerMouseEvent) => {
      const feature = e.features?.[0];
      if (!feature) return;
      const now = e.originalEvent?.timeStamp ?? 0;
      if (now && now === lastHandledTs) return;
      lastHandledTs = now;
      const veh = String(feature.properties?.vehicle_no ?? "");
      if (veh) {
        onBusSelect(veh);
      }
    };
    for (const lid of [CARTOON_LAYER_ID, BADGE_LAYER_ID, CIRCLE_LAYER_ID]) {
      map.on("click", lid, handleLayerClick);
      map.on("mouseenter", lid, () => {
        map.getCanvas().style.cursor = "pointer";
      });
      map.on("mouseleave", lid, () => {
        map.getCanvas().style.cursor = "";
      });
    }
  }
}

export function setBusLayerClassicMode(
  map: MapLibreMap,
  classic: boolean
): void {
  _classicMode = classic;
  if (map.getLayer(CARTOON_LAYER_ID)) {
    map.setLayoutProperty(CARTOON_LAYER_ID, "visibility", classic ? "none" : "visible");
  }
  if (map.getLayer(BADGE_LAYER_ID)) {
    map.setLayoutProperty(BADGE_LAYER_ID, "visibility", classic ? "none" : "visible");
  }
  if (map.getLayer(CIRCLE_LAYER_ID)) {
    if (classic) {
      map.setPaintProperty(CIRCLE_LAYER_ID, "circle-opacity", [
        "case",
        ["boolean", ["get", "rendered_3d"], false],
        0.01,
        ["boolean", ["get", "stale_fix"], false],
        0.42,
        0.94,
      ]);
      map.setPaintProperty(CIRCLE_LAYER_ID, "circle-stroke-opacity", [
        "case",
        ["boolean", ["get", "selected"], false],
        1.0,
        ["boolean", ["get", "rendered_3d"], false],
        0.01,
        1.0,
      ]);
    } else {
      map.setPaintProperty(CIRCLE_LAYER_ID, "circle-opacity", [
        "step",
        ["zoom"],
        ["case", ["boolean", ["get", "stale_fix"], false], 0.42, 0.94],
        12,
        0.01,
      ]);
      map.setPaintProperty(CIRCLE_LAYER_ID, "circle-stroke-opacity", [
        "step",
        ["zoom"],
        1.0,
        12,
        ["case", ["boolean", ["get", "selected"], false], 1.0, 0.01],
      ]);
    }
  }
}

export function applyBusLayerFilter(
  map: MapLibreMap,
  filters: MapFilterState
): void {
  const filterExpr = buildMapLibreBusFilter(filters);
  if (map.getLayer(CIRCLE_LAYER_ID)) {
    const notDim: unknown[] = ["!=", ["boolean", ["get", "focus_dim"], false], true];
    map.setFilter(
      CIRCLE_LAYER_ID,
      (filterExpr ? ["all", notDim, filterExpr] : notDim) as maplibregl.FilterSpecification
    );
  }
  if (map.getLayer(CARTOON_LAYER_ID)) {
    const not3d: unknown[] = [
      "all",
      ["!=", ["boolean", ["get", "rendered_3d"], false], true],
      ["!=", ["boolean", ["get", "focus_dim"], false], true],
    ];
    map.setFilter(
      CARTOON_LAYER_ID,
      (filterExpr ? ["all", not3d, filterExpr] : not3d) as maplibregl.FilterSpecification
    );
  }
  if (map.getLayer(BADGE_LAYER_ID)) {
    const hasRoute: unknown[] = [
      "all",
      ["!=", ["coalesce", ["get", "badge_label"], ["get", "route_no"], ""], ""],
      ["!=", ["boolean", ["get", "focus_dim"], false], true],
    ];
    map.setFilter(
      BADGE_LAYER_ID,
      (filterExpr ? ["all", hasRoute, filterExpr] : hasRoute) as maplibregl.FilterSpecification
    );
  }
}

export function busMatchesFilter(bus: Bus, filters: MapFilterState): boolean {
  if (filters.inServiceOnly && bus.in_service === false) return false;
  const activeTypes = filters.types.filter((t) => t && t !== "all");
  if (activeTypes.length > 0) {
    const tags = bus.tags || [];
    const isAc =
      tags.includes("ac") ||
      bus.bus_type === "ac_volvo" ||
      bus.bus_type === "vajra" ||
      bus.bus_type === "vayu_vajra";
    const isLowFloor =
      tags.includes("low_floor") || bus.bus_type === "low_floor";
    const matched = activeTypes.some((tok) => {
      if (tok === "ac") return isAc;
      if (tok === "non_ac") return !isAc;
      if (tok === "low_floor") return isLowFloor;
      if (tok === "regular") {
        return bus.bus_type === "ordinary" && bus.service_family !== "express";
      }
      if (tok === "express") {
        return bus.type_key === "express" || bus.service_family === "express";
      }
      return bus.bus_type === tok;
    });
    if (!matched) return false;
  }
  const rq = filters.routeQuery.trim().toUpperCase();
  if (rq && !(bus.route_no || "").toUpperCase().includes(rq)) return false;
  const dq = filters.depot.trim().toLowerCase();
  if (dq && (bus.depot || "").toLowerCase() !== dq) return false;
  return true;
}

export interface BusLayerUpdateOptions {
  is3DActive?: boolean;
  dotFallbackVehicles?: ReadonlySet<string>;
  selectedVehicleNo?: string | null;
  focusMode?: FocusModeState;
}

export function updateBusLayerData(
  map: MapLibreMap,
  buses: Bus[],
  opts?: BusLayerUpdateOptions,
): void {
  const source = map.getSource(SOURCE_ID) as GeoJSONSource | undefined;
  if (!source) return;
  const selUpper = opts?.selectedVehicleNo ? opts.selectedVehicleNo.toUpperCase() : null;
  const active3d = Boolean(opts?.is3DActive);
  const dotFallback = opts?.dotFallbackVehicles;
  const focus = opts?.focusMode ?? { kind: "none" };

  source.setData({
    type: "FeatureCollection",
    features: buses.map((bus) => {
      const tags = bus.tags || [];
      const isAc =
        tags.includes("ac") ||
        bus.bus_type === "ac_volvo" ||
        bus.bus_type === "vajra" ||
        bus.bus_type === "vayu_vajra";
      const isLowFloor =
        tags.includes("low_floor") || bus.bus_type === "low_floor";
      const isSel = selUpper !== null && bus.vehicle_no.toUpperCase() === selUpper;
      const ev = evaluateFocusBus(bus, focus);
      const rendered3d = active3d && !ev.dim && !(dotFallback?.has(bus.vehicle_no));
      return {
        type: "Feature",
        geometry: {
          type: "Point",
          coordinates: [bus.lon, bus.lat],
        },
        properties: {
          vehicle_no: bus.vehicle_no,
          route_no: bus.route_no ?? "",
          badge_label: ev.badgeText || bus.route_no || "",
          route_id: bus.route_id ?? "",
          bus_type: bus.bus_type,
          type_key: bus.type_key ?? bus.bus_type,
          service_family: bus.service_family ?? "regular",
          in_service: bus.in_service !== false,
          is_ac: isAc,
          is_low_floor: isLowFloor,
          stale_fix: Boolean(bus.stale_fix),
          fix_age_seconds: bus.fix_age_seconds ?? 0,
          depot: bus.depot ?? "",
          heading: bus.heading ?? 0,
          updated_at: bus.updated_at,
          rendered_3d: rendered3d,
          selected: isSel,
          focus_dim: ev.dim && !isSel,
          focus_next: ev.isNextBoardable,
          focus_color: ev.dirColor ?? "",
        },
      };
    }),
  });
}
