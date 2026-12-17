import { fetchBusDetail } from "../api/client";
import { APP_CONFIG } from "../config";
import { getLang, localizedStopName, t } from "../i18n";
import { resolveDestinationLabel } from "../map/bus3dUtils";
import { getWatchedBus, pushRecentBus, setWatchedBus } from "../state/storage";
import type { BusDetailResponse } from "../types/api";
import { busTypeBadgeHtml, escapeHtml, etaBadgeHtml } from "./helpers";

export interface BusSheetCallbacks {
  onOpenRoute: (routeId: string) => void;
  onToggleTrack: (vehicleNo: string | null, lat?: number, lon?: number) => void;
  isTracking: (vehicleNo: string) => boolean;
  onWatchChanged?: () => void;
  onClose?: () => void;
  onStaleChange: (stale: boolean, ageSeconds: number | null) => void;
}

export class BusSheetController {
  private el: HTMLElement;
  private abortCtrl: AbortController | null = null;
  private callbacks: BusSheetCallbacks;
  private currentBus: BusDetailResponse | null = null;

  constructor(callbacks: BusSheetCallbacks) {
    this.el = document.getElementById("bus-sheet") as HTMLElement;
    this.callbacks = callbacks;
  }

  async show(vehicleNo: string): Promise<void> {
    if (this.abortCtrl) this.abortCtrl.abort();
    const ctrl = new AbortController();
    this.abortCtrl = ctrl;

    this.el.innerHTML = `
      <div class="sheet-header">
        <div class="sheet-title-wrap"><h2>${escapeHtml(vehicleNo)}</h2></div>
        <button type="button" class="icon-btn" id="bus-close-btn">&#10005;</button>
      </div>
      <div class="sheet-body"><div class="placeholder-box">${escapeHtml(t("loading"))}</div></div>
    `;
    this.el.classList.remove("hidden");
    this.el.querySelector("#bus-close-btn")?.addEventListener("click", () => this.hide());

    try {
      const res = await fetchBusDetail(vehicleNo, ctrl.signal);
      if (ctrl.signal.aborted) return;
      this.currentBus = res;
      this.callbacks.onStaleChange(res.stale, res.age_seconds);
      this.render(res);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      const body = this.el.querySelector(".sheet-body");
      if (body) {
        body.innerHTML = `<div class="placeholder-box">${escapeHtml(
          err instanceof Error ? err.message : "Bus details unavailable"
        )}</div>`;
      }
    }
  }

  hide(): void {
    if (this.abortCtrl) {
      this.abortCtrl.abort();
      this.abortCtrl = null;
    }
    this.currentBus = null;
    this.el.classList.add("hidden");
    this.callbacks.onClose?.();
  }

  private render(res: BusDetailResponse): void {
    const b = res.bus;
    pushRecentBus({
      vehicle_no: b.vehicle_no,
      route_no: b.route_no,
      route_id: b.route_id ?? null,
      bus_type: b.bus_type,
      lat: b.lat,
      lon: b.lon,
    });
    const speedStr =
      b.speed !== null && b.speed !== undefined
        ? `${Math.round(b.speed * 3.6)} km/h`
        : t("bus_not_available");
    const ageS = b.fix_age_seconds ?? 0;
    const updatedAgo = t("last_updated_ago", { s: ageS });

    const tagsHtml = (b.tags || [])
      .map((tg) => `<span class="tag-chip">${escapeHtml(tg)}</span>`)
      .join("");

    const hasUpcoming = Boolean(b.upcoming_stops && b.upcoming_stops.length > 0);
    const upcomingHtml = !hasUpcoming
      ? `<div class="placeholder-box">${escapeHtml(t("eta_unavailable"))}</div>`
      : b.upcoming_stops!
          .map(
            (st) => {
              const stopsText =
                st.stops_away === 1
                  ? t("stop_away_1")
                  : st.stops_away && st.stops_away > 1
                    ? t("stops_away", { n: st.stops_away })
                    : "";
              const distText =
                st.distance_along_m !== null && st.distance_along_m !== undefined
                  ? st.distance_along_m >= 1000
                    ? `${(st.distance_along_m / 1000).toFixed(1)} km`
                    : `${st.distance_along_m} m`
                  : "";
              const subMeta = [stopsText, distText].filter(Boolean).join(" · ");
              return `
          <div class="arrival-row">
            <div class="arrival-left">
              <div class="arrival-text">
                <span class="arrival-dest">${escapeHtml(localizedStopName(st.stop_name, st.stop_name_kn))}</span>
                ${subMeta ? `<span class="arrival-sub">${escapeHtml(subMeta)}</span>` : ""}
              </div>
            </div>
            <div class="arrival-right">${etaBadgeHtml(st.eta_seconds, st.eta_label)}</div>
          </div>`;
            }
          )
          .join("");

    const tracking = this.callbacks.isTracking(b.vehicle_no);
    const watched = getWatchedBus();
    const isWatching = watched?.vehicle_no === b.vehicle_no;
    const isAlertArmed = isWatching && (watched?.alert_stops_threshold ?? 0) > 0;

    const destLabel = resolveDestinationLabel(b, getLang());

    this.el.innerHTML = `
      <div class="sheet-header">
        <div class="sheet-title-wrap">
          <div class="bus-title-row">
            <h2>${escapeHtml(b.vehicle_no)}</h2>
            ${b.route_no ? `<span class="route-badge">${escapeHtml(b.route_no)}</span>` : ""}
            ${busTypeBadgeHtml(b.bus_type)}
            ${b.stale_fix ? `<span class="tag-chip tag-warn">${escapeHtml(t("stale_gps"))}</span>` : ""}
          </div>
          <p class="sheet-meta">${escapeHtml(t("bus_destination"))}: <strong>${escapeHtml(destLabel)}</strong></p>
          ${b.route_long_name ? `<p class="sheet-meta">${escapeHtml(b.route_long_name)}</p>` : ""}
        </div>
        <button type="button" class="icon-btn" id="bus-close-btn">&#10005;</button>
      </div>
      <div class="sheet-body sheet-scroll">
        <div class="meta-grid">
          <span>${escapeHtml(t("bus_speed"))}: <strong>${escapeHtml(speedStr)}</strong></span>
          <span><strong>${escapeHtml(updatedAgo)}</strong></span>
          ${b.depot ? `<span>Depot: <strong>${escapeHtml(b.depot)}</strong></span>` : ""}
        </div>
        <div class="sheet-meta">${escapeHtml(t("bus_illustrative_model"))}${b.model_id ? ` · ${escapeHtml(b.model_id)}` : ""}</div>
        ${tagsHtml ? `<div class="tags-row">${tagsHtml}</div>` : ""}
        <div class="seg-row seg-wrap">
          <button type="button" class="seg-btn ${tracking ? "is-active" : ""}" id="bus-track-btn">
            ${escapeHtml(t(tracking ? "bus_tracking_on" : "bus_track"))}
          </button>
          <button type="button" class="seg-btn ${isWatching ? "is-active" : ""}" id="bus-watch-btn">
            ${escapeHtml(t(isWatching ? "watching_bus" : "watch_bus"))}
          </button>
          ${
            APP_CONFIG.enableArrivalAlerts
              ? `<button type="button" class="chip-btn ${isAlertArmed ? "is-active-soft" : ""}" id="bus-alert-btn">${escapeHtml(t(isAlertArmed ? "alert_on" : "alert_when_near"))}</button>`
              : ""
          }
          <button type="button" class="chip-btn" id="bus-share-btn">${escapeHtml(t("bus_share"))}</button>
          ${
            b.route_id
              ? `<button type="button" class="chip-btn" id="bus-open-route">${escapeHtml(t("bus_open_route"))}</button>`
              : ""
          }
        </div>
        ${APP_CONFIG.enableArrivalAlerts && isAlertArmed ? `<div class="sheet-meta">${escapeHtml(t("alert_privacy_note"))}</div>` : ""}
        <div class="sub-section-title">${escapeHtml(t("bus_next_stops"))}</div>
        <div class="arrivals-list">${upcomingHtml}</div>
      </div>
    `;

    this.el.querySelector("#bus-close-btn")?.addEventListener("click", () => this.hide());
    this.el.querySelector("#bus-track-btn")?.addEventListener("click", () => {
      if (this.callbacks.isTracking(b.vehicle_no)) {
        this.callbacks.onToggleTrack(null);
      } else {
        this.callbacks.onToggleTrack(b.vehicle_no, b.lat, b.lon);
      }
      if (this.currentBus) this.render(this.currentBus);
    });
    this.el.querySelector("#bus-watch-btn")?.addEventListener("click", () => {
      const cur = getWatchedBus();
      if (cur?.vehicle_no === b.vehicle_no) {
        setWatchedBus(null);
      } else {
        setWatchedBus({
          vehicle_no: b.vehicle_no,
          route_no: b.route_no,
          route_id: b.route_id ?? null,
          alert_stops_threshold: 0,
        });
      }
      this.callbacks.onWatchChanged?.();
      if (this.currentBus) this.render(this.currentBus);
    });
    this.el.querySelector("#bus-alert-btn")?.addEventListener("click", async () => {
      if ("Notification" in window && Notification.permission === "default") {
        try {
          await Notification.requestPermission();
        } catch {
          // Fallback to in-page alert banner
        }
      }
      const cur = getWatchedBus();
      const nextThreshold =
        cur?.vehicle_no === b.vehicle_no && cur.alert_stops_threshold > 0 ? 0 : 3;
      setWatchedBus({
        vehicle_no: b.vehicle_no,
        route_no: b.route_no,
        route_id: b.route_id ?? null,
        alert_stops_threshold: nextThreshold,
      });
      this.callbacks.onWatchChanged?.();
      if (this.currentBus) this.render(this.currentBus);
    });
    this.el.querySelector("#bus-share-btn")?.addEventListener("click", async () => {
      const shareText = `BMTC Bus ${b.vehicle_no}${b.route_no ? ` (${b.route_no})` : ""}: https://maps.google.com/?q=${b.lat.toFixed(5)},${b.lon.toFixed(5)}`;
      if (navigator.share) {
        try {
          await navigator.share({ title: `BMTC ${b.vehicle_no}`, text: shareText });
          return;
        } catch {
          // Fall back to clipboard
        }
      }
      try {
        await navigator.clipboard.writeText(shareText);
        const btn = this.el.querySelector("#bus-share-btn");
        if (btn) btn.textContent = "Copied";
      } catch {
        // Ignore
      }
    });
    this.el.querySelector("#bus-open-route")?.addEventListener("click", () => {
      if (b.route_id) {
        this.hide();
        this.callbacks.onOpenRoute(b.route_id);
      }
    });
  }
}
