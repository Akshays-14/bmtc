import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import { APP_CONFIG } from "../config";
import type { StopsGeoJSON } from "../types/api";

const SOURCE_ID = "stops";
const CLUSTER_LAYER_ID = "stops-clusters";
const CLUSTER_COUNT_LAYER_ID = "stops-cluster-count";
const POINT_LAYER_ID = "stops-unclustered";
const CARTOON_POINT_LAYER_ID = "stops-cartoon-pins";
const LABEL_LAYER_ID = "stops-labels";

let _stopsClassicMode = false;
let _stopsLang: "en" | "kn" = "en";

function buildStopLabelExpr(lang: "en" | "kn"): unknown[] {
  return lang === "kn"
    ? ["coalesce", ["get", "name_kn"], ["get", "name"]]
    : ["coalesce", ["get", "name"], ""];
}

function registerCartoonStopSprite(map: MapLibreMap): void {
  if (typeof document === "undefined" || map.hasImage("stop-cartoon-pin")) return;
  const size = 32;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  // Post
  ctx.fillStyle = "#18181b";
  ctx.fillRect(14, 18, 4, 12);
  // Sign board
  ctx.fillStyle = "#fef08a";
  ctx.strokeStyle = "#18181b";
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.roundRect(5, 3, 22, 18, 5);
  ctx.fill();
  ctx.stroke();
  // Cute mini bus glyph inside sign
  ctx.fillStyle = "#0f766e";
  ctx.beginPath();
  ctx.roundRect(9, 6.5, 14, 11, 2.5);
  ctx.fill();
  ctx.fillStyle = "#bae6fd";
  ctx.fillRect(11, 8.5, 10, 4);
  const img = ctx.getImageData(0, 0, size, size);
  map.addImage("stop-cartoon-pin", img, { pixelRatio: 2 });
}

export interface SelectedStop {
  id: string;
  name: string;
  name_kn?: string | null;
  lon: number;
  lat: number;
}

export function initStopsLayer(
  map: MapLibreMap,
  onStopSelect: (stop: SelectedStop) => void
): void {
  if (map.getSource(SOURCE_ID)) return;
  registerCartoonStopSprite(map);

  map.addSource(SOURCE_ID, {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] },
    cluster: true,
    clusterMaxZoom: 14,
    clusterRadius: 44,
  });

  map.addLayer({
    id: CLUSTER_LAYER_ID,
    type: "circle",
    source: SOURCE_ID,
    minzoom: APP_CONFIG.stopsMinZoom,
    filter: ["has", "point_count"],
    paint: {
      "circle-color": "#1e293b",
      "circle-radius": [
        "step",
        ["get", "point_count"],
        14,
        20,
        18,
        60,
        22,
      ],
      "circle-stroke-color": "#ffffff",
      "circle-stroke-width": 1.5,
      "circle-opacity": 0.88,
    },
  });

  map.addLayer({
    id: CLUSTER_COUNT_LAYER_ID,
    type: "symbol",
    source: SOURCE_ID,
    minzoom: APP_CONFIG.stopsMinZoom,
    filter: ["has", "point_count"],
    layout: {
      "text-field": ["get", "point_count_abbreviated"],
      "text-size": 11,
      "text-allow-overlap": true,
    },
    paint: {
      "text-color": "#f8fafc",
    },
  });

  map.addLayer({
    id: POINT_LAYER_ID,
    type: "circle",
    source: SOURCE_ID,
    minzoom: APP_CONFIG.stopsMinZoom,
    filter: ["!", ["has", "point_count"]],
    paint: {
      "circle-color": "#ffffff",
      "circle-radius": [
        "interpolate",
        ["linear"],
        ["zoom"],
        12,
        4.5,
        15,
        7,
        17,
        9,
      ],
      "circle-stroke-color": "#18181b",
      "circle-stroke-width": 2,
      "circle-opacity": _stopsClassicMode ? 1 : 0.01,
      "circle-stroke-opacity": _stopsClassicMode ? 1 : 0.01,
    },
  });

  map.addLayer({
    id: CARTOON_POINT_LAYER_ID,
    type: "symbol",
    source: SOURCE_ID,
    minzoom: APP_CONFIG.stopsMinZoom,
    filter: ["!", ["has", "point_count"]],
    layout: {
      visibility: _stopsClassicMode ? "none" : "visible",
      "icon-image": "stop-cartoon-pin",
      "icon-size": ["interpolate", ["linear"], ["zoom"], 12, 0.7, 15, 0.95, 17, 1.15],
      "icon-anchor": "bottom",
      "icon-allow-overlap": false,
    },
  });

  map.addLayer({
    id: LABEL_LAYER_ID,
    type: "symbol",
    source: SOURCE_ID,
    minzoom: 15,
    filter: ["!", ["has", "point_count"]],
    layout: {
      "text-field": buildStopLabelExpr(_stopsLang) as unknown as maplibregl.ExpressionSpecification,
      "text-font": ["Noto Sans Regular"],
      "text-size": ["interpolate", ["linear"], ["zoom"], 15, 10.5, 17, 12.5],
      "text-offset": [0, 0.45],
      "text-anchor": "top",
      "text-optional": true,
      "text-max-width": 9,
    },
    paint: {
      "text-color": "#0f172a",
      "text-halo-color": "#ffffff",
      "text-halo-width": 1.6,
    },
  });

  map.on("click", CLUSTER_LAYER_ID, async (e) => {
    const features = map.queryRenderedFeatures(e.point, {
      layers: [CLUSTER_LAYER_ID],
    });
    const feature = features[0];
    if (!feature) return;
    const clusterId = feature.properties?.cluster_id as number | undefined;
    const src = map.getSource(SOURCE_ID) as GeoJSONSource | undefined;
    if (clusterId === undefined || !src) return;
    try {
      const zoom = await src.getClusterExpansionZoom(clusterId);
      const geom = feature.geometry as GeoJSON.Point;
      map.easeTo({
        center: geom.coordinates as [number, number],
        zoom: Math.max(zoom, map.getZoom() + 1),
      });
    } catch {
      // Ignore transient cluster query errors
    }
  });

  let lastStopTapTs = -1;
  const handleStopTap = (e: maplibregl.MapLayerMouseEvent) => {
    const feature = e.features?.[0];
    if (!feature) return;
    const ts = e.originalEvent?.timeStamp ?? 0;
    if (ts && ts === lastStopTapTs) return;
    lastStopTapTs = ts;
    const geom = feature.geometry as GeoJSON.Point;
    const coords = geom.coordinates as [number, number];
    const id = String(feature.properties?.id ?? "");
    const name = String(feature.properties?.name ?? "Bus Stop");
    const nameKn = feature.properties?.name_kn
      ? String(feature.properties.name_kn)
      : null;
    if (!id) return;
    onStopSelect({ id, name, name_kn: nameKn, lon: coords[0], lat: coords[1] });
  };
  map.on("click", POINT_LAYER_ID, handleStopTap);
  map.on("click", CARTOON_POINT_LAYER_ID, handleStopTap);

  for (const layerId of [CLUSTER_LAYER_ID, POINT_LAYER_ID, CARTOON_POINT_LAYER_ID]) {
    map.on("mouseenter", layerId, () => {
      map.getCanvas().style.cursor = "pointer";
    });
    map.on("mouseleave", layerId, () => {
      map.getCanvas().style.cursor = "";
    });
  }
}

export function setStopsLanguage(map: MapLibreMap, lang: "en" | "kn"): void {
  _stopsLang = lang;
  if (map.getLayer(LABEL_LAYER_ID)) {
    map.setLayoutProperty(LABEL_LAYER_ID, "text-field", buildStopLabelExpr(lang));
  }
}

export function setStopsClassicMode(map: MapLibreMap, classic: boolean): void {
  _stopsClassicMode = classic;
  if (map.getLayer(CARTOON_POINT_LAYER_ID)) {
    map.setLayoutProperty(
      CARTOON_POINT_LAYER_ID,
      "visibility",
      classic ? "none" : "visible"
    );
  }
  if (map.getLayer(POINT_LAYER_ID)) {
    map.setPaintProperty(POINT_LAYER_ID, "circle-opacity", classic ? 1 : 0.01);
    map.setPaintProperty(POINT_LAYER_ID, "circle-stroke-opacity", classic ? 1 : 0.01);
  }
}

export function setStopsData(map: MapLibreMap, data: StopsGeoJSON): void {
  const source = map.getSource(SOURCE_ID) as GeoJSONSource | undefined;
  if (!source) return;
  source.setData(data);
}
