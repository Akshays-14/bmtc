export interface AppConfig {
  apiBaseUrl: string;
  tileStyleUrl: string;
  pollIntervalMs: number;
  bengaluruCenter: [number, number];
  defaultZoom: number;
  stopsMinZoom: number;
  enableArrivalAlerts: boolean;
  animationFps: number;
  staleFixSeconds: number;
  maxClientJumpM: number;
}

const rawApiBase = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "";
const rawTileStyle =
  (import.meta.env.VITE_TILE_STYLE_URL as string | undefined) ??
  "https://tiles.openfreemap.org/styles/liberty";
const rawPollMs = Number(
  (import.meta.env.VITE_POLL_INTERVAL_MS as string | undefined) ?? "10000"
);
const rawAlerts = (import.meta.env.VITE_ENABLE_ALERTS as string | undefined) ?? "true";

export const APP_CONFIG: AppConfig = {
  apiBaseUrl: rawApiBase.replace(/\/+$/, ""),
  tileStyleUrl: rawTileStyle.trim(),
  pollIntervalMs:
    Number.isFinite(rawPollMs) && rawPollMs >= 3000 ? rawPollMs : 10000,
  bengaluruCenter: [77.5946, 12.9716],
  defaultZoom: 12,
  stopsMinZoom: 12,
  enableArrivalAlerts: rawAlerts !== "false",
  animationFps: 24,
  staleFixSeconds: 180,
  maxClientJumpM: 600,
};
