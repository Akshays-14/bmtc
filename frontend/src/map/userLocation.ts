import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";
import { APP_CONFIG } from "../config";

const POINT_SOURCE_ID = "user-location-point";
const ACCURACY_SOURCE_ID = "user-location-accuracy";
const ACCURACY_FILL_ID = "user-location-accuracy-fill";
const ACCURACY_RING_ID = "user-location-accuracy-ring";
const DOT_HALO_ID = "user-location-dot-halo";
const DOT_ID = "user-location-dot";

let lastUserCoords: { lat: number; lon: number } | null = null;

export function getLastUserCoords(): { lat: number; lon: number } | null {
  return lastUserCoords;
}

function buildAccuracyPolygon(
  lon: number,
  lat: number,
  radiusMeters: number,
  steps = 48
): GeoJSON.Feature<GeoJSON.Polygon> {
  const clampedRadius = Math.min(Math.max(radiusMeters, 5), 5000);
  const latRad = (lat * Math.PI) / 180;
  const degLat = clampedRadius / 110574;
  const degLon = clampedRadius / (111320 * Math.cos(latRad));

  const ring: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const angle = (i / steps) * 2 * Math.PI;
    ring.push([
      lon + degLon * Math.cos(angle),
      lat + degLat * Math.sin(angle),
    ]);
  }
  return {
    type: "Feature",
    geometry: { type: "Polygon", coordinates: [ring] },
    properties: {},
  };
}

export function initUserLocationLayer(map: MapLibreMap): void {
  if (!map.getSource(ACCURACY_SOURCE_ID)) {
    map.addSource(ACCURACY_SOURCE_ID, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
  }
  if (!map.getSource(POINT_SOURCE_ID)) {
    map.addSource(POINT_SOURCE_ID, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
  }

  map.addLayer({
    id: ACCURACY_FILL_ID,
    type: "fill",
    source: ACCURACY_SOURCE_ID,
    paint: {
      "fill-color": "#3b82f6",
      "fill-opacity": 0.14,
    },
  });

  map.addLayer({
    id: ACCURACY_RING_ID,
    type: "line",
    source: ACCURACY_SOURCE_ID,
    paint: {
      "line-color": "#3b82f6",
      "line-width": 1.25,
      "line-opacity": 0.45,
    },
  });

  map.addLayer({
    id: DOT_HALO_ID,
    type: "circle",
    source: POINT_SOURCE_ID,
    paint: {
      "circle-radius": 10,
      "circle-color": "#ffffff",
      "circle-opacity": 0.95,
    },
  });

  map.addLayer({
    id: DOT_ID,
    type: "circle",
    source: POINT_SOURCE_ID,
    paint: {
      "circle-radius": 6.5,
      "circle-color": "#2563eb",
    },
  });

  if (lastUserCoords) {
    setUserLocationData(map, lastUserCoords.lon, lastUserCoords.lat, 30);
  }
}

function setUserLocationData(
  map: MapLibreMap,
  lon: number,
  lat: number,
  accuracyMeters: number
): void {
  const ptSrc = map.getSource(POINT_SOURCE_ID) as GeoJSONSource | undefined;
  const accSrc = map.getSource(ACCURACY_SOURCE_ID) as GeoJSONSource | undefined;

  if (ptSrc) {
    ptSrc.setData({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [lon, lat] },
          properties: {},
        },
      ],
    });
  }

  if (accSrc) {
    accSrc.setData({
      type: "FeatureCollection",
      features: [buildAccuracyPolygon(lon, lat, accuracyMeters)],
    });
  }
}

export function requestBrowserLocation(
  map: MapLibreMap,
  onSuccess: (coords: { lat: number; lon: number }) => void,
  onError: (message: string) => void
): void {
  if (!window.isSecureContext) {
    onError(
      "Location requires HTTPS or localhost. Open via an HTTPS tunnel or deployed URL."
    );
    return;
  }
  if (!("geolocation" in navigator)) {
    onError("Geolocation is not supported by this browser.");
    return;
  }

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { longitude, latitude, accuracy } = pos.coords;
      lastUserCoords = { lat: latitude, lon: longitude };
      setUserLocationData(map, longitude, latitude, accuracy || 30);
      onSuccess(lastUserCoords);
    },
    (err) => {
      if (err.code === err.PERMISSION_DENIED) {
        onError(
          "Location permission denied. Enable location access in browser settings."
        );
      } else if (err.code === err.POSITION_UNAVAILABLE) {
        onError("Your location is currently unavailable. Showing Bengaluru.");
      } else if (err.code === err.TIMEOUT) {
        onError("Location request timed out. Showing Bengaluru.");
      } else {
        onError("Unable to determine your location.");
      }
      if (map.getZoom() < 10) {
        map.flyTo({
          center: APP_CONFIG.bengaluruCenter,
          zoom: APP_CONFIG.defaultZoom,
        });
      }
    },
    {
      enableHighAccuracy: true,
      timeout: 10000,
      maximumAge: 15000,
    }
  );
}

export function bindLocateButton(
  button: HTMLButtonElement,
  map: MapLibreMap,
  onError: (message: string) => void,
  onSuccess?: (coords: { lat: number; lon: number }) => void
): void {
  button.addEventListener("click", () => {
    button.disabled = true;
    button.classList.add("is-loading");
    requestBrowserLocation(
      map,
      (coords) => {
        button.disabled = false;
        button.classList.remove("is-loading");
        map.flyTo({
          center: [coords.lon, coords.lat],
          zoom: Math.max(map.getZoom(), 15),
          duration: 750,
        });
        onSuccess?.(coords);
      },
      (msg) => {
        button.disabled = false;
        button.classList.remove("is-loading");
        onError(msg);
      }
    );
  });
}
