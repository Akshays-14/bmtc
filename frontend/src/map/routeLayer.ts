import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import type { PlanOption, RouteDetailResponse } from "../types/api";
import type { SelectedStop } from "./stopsLayer";

const LINE_SOURCE_ID = "selected-route-lines";
const WALK_SOURCE_ID = "selected-plan-walks";
const STOP_SOURCE_ID = "selected-route-stops";
const LINE_OUTLINE_LAYER_ID = "selected-route-outline";
const LINE_LAYER_ID = "selected-route-line";
const LINE_LABEL_LAYER_ID = "selected-route-line-labels";
const WALK_LAYER_ID = "selected-plan-walk-line";
const STOP_LAYER_ID = "selected-route-stops-circle";

export function initRouteLayer(
  map: MapLibreMap,
  onStopSelect: (stop: SelectedStop) => void
): void {
  if (!map.getSource(LINE_SOURCE_ID)) {
    map.addSource(LINE_SOURCE_ID, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
  }
  if (!map.getSource(WALK_SOURCE_ID)) {
    map.addSource(WALK_SOURCE_ID, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
  }
  if (!map.getSource(STOP_SOURCE_ID)) {
    map.addSource(STOP_SOURCE_ID, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
  }

  const beforeId = map.getLayer("stops-clusters") ? "stops-clusters" : undefined;

  map.addLayer(
    {
      id: LINE_OUTLINE_LAYER_ID,
      type: "line",
      source: LINE_SOURCE_ID,
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": [
          "match",
          ["get", "direction_id"],
          1,
          "#22d3ee",
          2,
          "#34d399",
          "#a855f7",
        ],
        "line-width": 11,
        "line-blur": 4,
        "line-opacity": 0.52,
      },
    },
    beforeId
  );

  map.addLayer(
    {
      id: LINE_LAYER_ID,
      type: "line",
      source: LINE_SOURCE_ID,
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": [
          "match",
          ["get", "direction_id"],
          1,
          "#0284c7",
          2,
          "#059669",
          "#7c3aed",
        ],
        "line-width": 4.4,
        "line-opacity": 0.96,
      },
    },
    beforeId
  );

  map.addLayer(
    {
      id: LINE_LABEL_LAYER_ID,
      type: "symbol",
      source: LINE_SOURCE_ID,
      layout: {
        "symbol-placement": "line",
        "symbol-spacing": 240,
        "text-field": ["coalesce", ["get", "route_no"], ""],
        "text-size": 11.5,
        "text-max-angle": 35,
        "text-allow-overlap": false,
        "text-ignore-placement": false,
      },
      paint: {
        "text-color": "#0f172a",
        "text-halo-color": "#fef08a",
        "text-halo-width": 2.2,
      },
    },
    beforeId
  );

  map.addLayer(
    {
      id: WALK_LAYER_ID,
      type: "line",
      source: WALK_SOURCE_ID,
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": "#475569",
        "line-width": 3,
        "line-dasharray": [2, 2],
      },
    },
    beforeId
  );

  map.addLayer({
    id: STOP_LAYER_ID,
    type: "circle",
    source: STOP_SOURCE_ID,
    paint: {
      "circle-color": "#facc15",
      "circle-radius": 5.5,
      "circle-stroke-color": "#0f172a",
      "circle-stroke-width": 2,
    },
  });

  map.on("click", STOP_LAYER_ID, (e) => {
    const feature = e.features?.[0];
    if (!feature) return;
    const geom = feature.geometry as GeoJSON.Point;
    const coords = geom.coordinates as [number, number];
    onStopSelect({
      id: String(feature.properties?.id ?? ""),
      name: String(feature.properties?.name ?? "Stop"),
      name_kn: feature.properties?.name_kn ? String(feature.properties.name_kn) : null,
      lon: coords[0],
      lat: coords[1],
    });
  });

  map.on("mouseenter", STOP_LAYER_ID, () => {
    map.getCanvas().style.cursor = "pointer";
  });
  map.on("mouseleave", STOP_LAYER_ID, () => {
    map.getCanvas().style.cursor = "";
  });
}

export function drawRouteDetail(
  map: MapLibreMap,
  detail: RouteDetailResponse,
  directionId?: number
): void {
  const lineSrc = map.getSource(LINE_SOURCE_ID) as GeoJSONSource | undefined;
  const walkSrc = map.getSource(WALK_SOURCE_ID) as GeoJSONSource | undefined;
  const stopSrc = map.getSource(STOP_SOURCE_ID) as GeoJSONSource | undefined;

  const shapes =
    directionId !== undefined
      ? detail.shapes.filter((s) => s.direction_id === directionId)
      : detail.shapes;
  const dirStops =
    directionId !== undefined && detail.directions
      ? detail.directions.find((d) => d.direction_id === directionId)?.stops ??
        detail.stops
      : detail.stops;

  if (walkSrc) {
    walkSrc.setData({ type: "FeatureCollection", features: [] });
  }

  if (lineSrc) {
    lineSrc.setData({
      type: "FeatureCollection",
      features: shapes.map((s) => ({
        type: "Feature",
        geometry: {
          type: "LineString",
          coordinates: s.coordinates,
        },
        properties: {
          shape_id: s.shape_id,
          direction_id: s.direction_id,
          headsign: s.headsign,
          route_no: detail.route_short_name,
        },
      })),
    });
  }

  if (stopSrc) {
    stopSrc.setData({
      type: "FeatureCollection",
      features: dirStops.map((st) => ({
        type: "Feature",
        geometry: {
          type: "Point",
          coordinates: [st.lon, st.lat],
        },
        properties: {
          id: st.stop_id,
          name: st.stop_name,
          name_kn: st.stop_name_kn ?? "",
          seq: st.stop_sequence,
        },
      })),
    });
  }

  if (detail.bbox) {
    const [minLon, minLat, maxLon, maxLat] = detail.bbox;
    const isNarrow = window.innerWidth < 640;
    map.fitBounds(
      [
        [minLon, minLat],
        [maxLon, maxLat],
      ],
      {
        padding: isNarrow
          ? { top: 90, right: 32, bottom: 220, left: 32 }
          : { top: 90, right: 64, bottom: 160, left: 64 },
        maxZoom: 15,
        duration: 650,
      }
    );
  }
}

export function drawPlanOption(map: MapLibreMap, option: PlanOption): void {
  const lineSrc = map.getSource(LINE_SOURCE_ID) as GeoJSONSource | undefined;
  const walkSrc = map.getSource(WALK_SOURCE_ID) as GeoJSONSource | undefined;
  const stopSrc = map.getSource(STOP_SOURCE_ID) as GeoJSONSource | undefined;

  const lineFeatures: GeoJSON.Feature[] = [];
  const walkFeatures: GeoJSON.Feature[] = [];
  const stopFeatures: GeoJSON.Feature[] = [];

  let minLon = 180;
  let minLat = 90;
  let maxLon = -180;
  let maxLat = -90;

  option.legs.forEach((leg, idx) => {
    for (const [lon, lat] of leg.coordinates) {
      minLon = Math.min(minLon, lon);
      maxLon = Math.max(maxLon, lon);
      minLat = Math.min(minLat, lat);
      maxLat = Math.max(maxLat, lat);
    }
    lineFeatures.push({
      type: "Feature",
      geometry: { type: "LineString", coordinates: leg.coordinates },
      properties: { direction_id: idx === 0 ? 0 : 2, route_no: leg.route_no },
    });

    for (const st of [leg.board_stop, leg.alight_stop]) {
      stopFeatures.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [st.lon, st.lat] },
        properties: {
          id: st.stop_id,
          name: st.stop_name,
          name_kn: st.stop_name_kn ?? "",
        },
      });
    }

    if (idx > 0) {
      const prevAlight = option.legs[idx - 1].alight_stop;
      if (prevAlight.stop_id !== leg.board_stop.stop_id) {
        walkFeatures.push({
          type: "Feature",
          geometry: {
            type: "LineString",
            coordinates: [
              [prevAlight.lon, prevAlight.lat],
              [leg.board_stop.lon, leg.board_stop.lat],
            ],
          },
          properties: {},
        });
      }
    }
  });

  if (lineSrc) lineSrc.setData({ type: "FeatureCollection", features: lineFeatures });
  if (walkSrc) walkSrc.setData({ type: "FeatureCollection", features: walkFeatures });
  if (stopSrc) stopSrc.setData({ type: "FeatureCollection", features: stopFeatures });

  if (minLon <= maxLon && minLat <= maxLat) {
    map.fitBounds(
      [
        [minLon, minLat],
        [maxLon, maxLat],
      ],
      {
        padding: { top: 90, right: 40, bottom: 260, left: 40 },
        maxZoom: 15,
        duration: 650,
      }
    );
  }
}

export function clearRouteLayer(map: MapLibreMap): void {
  const lineSrc = map.getSource(LINE_SOURCE_ID) as GeoJSONSource | undefined;
  const walkSrc = map.getSource(WALK_SOURCE_ID) as GeoJSONSource | undefined;
  const stopSrc = map.getSource(STOP_SOURCE_ID) as GeoJSONSource | undefined;
  if (lineSrc) lineSrc.setData({ type: "FeatureCollection", features: [] });
  if (walkSrc) walkSrc.setData({ type: "FeatureCollection", features: [] });
  if (stopSrc) stopSrc.setData({ type: "FeatureCollection", features: [] });
}
