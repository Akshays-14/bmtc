import type { Map as MapLibreMap } from "maplibre-gl";

const APP_OWNED_LAYER_PREFIXES = ["stops-", "live-buses-", "route-", "user-loc-"];
const SKIP_BASEMAP_LAYER_IDS = new Set([
  "highway-shield-non-us",
  "highway-shield-us-interstate",
  "road_shield_us",
]);

export const KANNADA_TEXT_FIELD_EXPR: unknown[] = [
  "coalesce",
  ["get", "name:kn"],
  ["get", "name"],
];

export function isSwitchableBasemapLabelLayer(
  layerId: string,
  layerType: string,
  sourceLayer: string | undefined,
  textField: unknown,
): boolean {
  if (layerType !== "symbol" || textField === undefined || textField === null) {
    return false;
  }
  for (const pref of APP_OWNED_LAYER_PREFIXES) {
    if (layerId.startsWith(pref)) return false;
  }
  if (SKIP_BASEMAP_LAYER_IDS.has(layerId)) return false;
  const serialized = JSON.stringify(textField);
  if (serialized.includes('"ref"') && !serialized.includes('"name')) {
    return false;
  }
  // Cover places, roads, water, POIs, transit
  if (sourceLayer) {
    return (
      sourceLayer === "place" ||
      sourceLayer === "transportation_name" ||
      sourceLayer === "water_name" ||
      sourceLayer === "waterway" ||
      sourceLayer === "poi" ||
      sourceLayer === "aerodrome_label" ||
      serialized.includes("name")
    );
  }
  return serialized.includes("name");
}

export function buildBasemapTextField(
  lang: "en" | "kn",
  originalExpr: unknown,
): unknown {
  if (lang === "kn") {
    return KANNADA_TEXT_FIELD_EXPR;
  }
  return originalExpr;
}

export class BasemapLanguageController {
  private readonly originalTextFields = new Map<string, unknown>();

  clearCache(): void {
    this.originalTextFields.clear();
  }

  apply(map: MapLibreMap, lang: "en" | "kn"): number {
    let updated = 0;
    try {
      const style = map.getStyle();
      const layers = style?.layers ?? [];
      for (const layer of layers) {
        const lid = layer.id;
        const tf = (layer.layout as Record<string, unknown> | undefined)?.["text-field"];
        const sourceLayer = (layer as { "source-layer"?: string })["source-layer"];
        if (!isSwitchableBasemapLabelLayer(lid, layer.type, sourceLayer, tf)) {
          continue;
        }
        if (!this.originalTextFields.has(lid)) {
          this.originalTextFields.set(lid, tf);
        }
        const orig = this.originalTextFields.get(lid);
        const targetExpr = buildBasemapTextField(lang, orig);
        map.setLayoutProperty(lid, "text-field", targetExpr);
        updated += 1;
      }
    } catch {
      // Ignore if minimal fallback style has no vector symbol layers yet
    }
    return updated;
  }
}
