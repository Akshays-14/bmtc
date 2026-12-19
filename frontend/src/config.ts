export interface AppConfig {
  apiBaseUrl: string;
  tileStyleUrl: string;
  pollIntervalMs: number;
  bengaluruCenter: [number, number];
  defaultZoom: number;
  stopsMinZoom: number;
  enableArrivalAlerts: boolean;
  enableReclaimModels: boolean;
  disableReclaimUpstream: boolean;
  animationFps: number;
  staleFixSeconds: number;
  maxClientJumpM: number;
}

const rawApiBase =
  (import.meta.env.VITE_API_BASE as string | undefined) ??
  (import.meta.env.VITE_API_BASE_URL as string | undefined) ??
  "";
const rawTileStyle =
  (import.meta.env.VITE_TILE_STYLE_URL as string | undefined) ??
  "https://tiles.openfreemap.org/styles/liberty";
const rawPollMs = Number(
  (import.meta.env.VITE_POLL_INTERVAL_MS as string | undefined) ?? "12000"
);
const rawAlerts = (import.meta.env.VITE_ENABLE_ALERTS as string | undefined) ?? "true";
const rawReclaimModels =
  (import.meta.env.VITE_ENABLE_RECLAIM_MODELS as string | undefined) ?? "true";
const rawDisableUpstream =
  (import.meta.env.VITE_DISABLE_RECLAIM_UPSTREAM as string | undefined) ??
  (import.meta.env.DISABLE_RECLAIM_UPSTREAM as string | undefined) ??
  "0";

export const APP_CONFIG: AppConfig = {
  apiBaseUrl: rawApiBase.replace(/\/+$/, ""),
  tileStyleUrl: rawTileStyle.trim(),
  pollIntervalMs:
    Number.isFinite(rawPollMs) && rawPollMs >= 5000 ? rawPollMs : 12000,
  bengaluruCenter: [77.5946, 12.9716],
  defaultZoom: 12,
  stopsMinZoom: 12,
  enableArrivalAlerts: rawAlerts !== "false",
  enableReclaimModels:
    rawReclaimModels.trim().toLowerCase() !== "false" &&
    rawReclaimModels.trim() !== "0",
  disableReclaimUpstream:
    rawDisableUpstream.trim().toLowerCase() === "true" ||
    rawDisableUpstream.trim() === "1",
  animationFps: 24,
  staleFixSeconds: 180,
  maxClientJumpM: 600,
};

export function getEffectivePollIntervalMs(): number {
  const base = Math.max(10000, APP_CONFIG.pollIntervalMs);
  const conn = (navigator as unknown as { connection?: { saveData?: boolean } }).connection;
  if (conn && conn.saveData === true) {
    return Math.max(25000, base * 2);
  }
  return base;
}
