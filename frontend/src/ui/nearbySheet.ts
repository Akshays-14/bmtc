import { fetchNearbyStops } from "../api/client";
import { APP_CONFIG } from "../config";
import { localizedStopName, t } from "../i18n";
import type { SelectedStop } from "../map/stopsLayer";
import { getLastUserCoords } from "../map/userLocation";
import type { NearbyStopItem } from "../types/api";
import { escapeHtml, etaBadgeHtml } from "./helpers";

export class NearbySheetController {
  private el: HTMLElement;
  private abortCtrl: AbortController | null = null;
  private onSelectStop: (stop: SelectedStop) => void;
  private onRequestLocate: () => void;
  private onStaleChange: (stale: boolean, ageSeconds: number | null) => void;

  constructor(
    onSelectStop: (stop: SelectedStop) => void,
    onRequestLocate: () => void,
    onStaleChange: (stale: boolean, ageSeconds: number | null) => void
  ) {
    this.el = document.getElementById("nearby-sheet") as HTMLElement;
    this.onSelectStop = onSelectStop;
    this.onRequestLocate = onRequestLocate;
    this.onStaleChange = onStaleChange;
  }

  async show(fallbackCenter?: [number, number]): Promise<void> {
    this.el.classList.remove("hidden");
    const gps = getLastUserCoords();
    const lat = gps?.lat ?? fallbackCenter?.[1] ?? APP_CONFIG.bengaluruCenter[1];
    const lon = gps?.lon ?? fallbackCenter?.[0] ?? APP_CONFIG.bengaluruCenter[0];
    const usingGps = Boolean(gps);

    this.el.innerHTML = `
      <div class="sheet-header">
        <div class="sheet-title-wrap">
          <h2>${escapeHtml(t("nearby_title"))}</h2>
          <p class="sheet-meta">${escapeHtml(t(usingGps ? "nearby_using_gps" : "nearby_using_city"))}</p>
        </div>
        <div class="sheet-actions">
          <button type="button" class="chip-btn" id="nearby-gps-btn">${escapeHtml(t("locate_me"))}</button>
          <button type="button" class="chip-btn" id="nearby-ref-btn">${escapeHtml(t("nearby_refresh"))}</button>
        </div>
      </div>
      <div class="sheet-body"><div class="placeholder-box">${escapeHtml(t("loading"))}</div></div>
    `;
    this.el.querySelector("#nearby-gps-btn")?.addEventListener("click", () => {
      this.onRequestLocate();
    });
    this.el.querySelector("#nearby-ref-btn")?.addEventListener("click", () => {
      void this.show(fallbackCenter);
    });

    if (this.abortCtrl) this.abortCtrl.abort();
    const ctrl = new AbortController();
    this.abortCtrl = ctrl;

    try {
      const res = await fetchNearbyStops(lat, lon, ctrl.signal);
      if (ctrl.signal.aborted) return;
      this.onStaleChange(res.stale, res.age_seconds);
      this.renderStops(res.stops);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      const body = this.el.querySelector(".sheet-body");
      if (body) {
        body.innerHTML = `<div class="placeholder-box">${escapeHtml(
          err instanceof Error ? err.message : "Failed to load nearby stops"
        )}</div>`;
      }
    }
  }

  hide(): void {
    if (this.abortCtrl) {
      this.abortCtrl.abort();
      this.abortCtrl = null;
    }
    this.el.classList.add("hidden");
  }

  private renderStops(stops: NearbyStopItem[]): void {
    const body = this.el.querySelector(".sheet-body");
    if (!body) return;
    body.classList.add("sheet-scroll");

    if (stops.length === 0) {
      body.innerHTML = `<div class="placeholder-box">${escapeHtml(t("nearby_empty"))}</div>`;
      return;
    }

    body.innerHTML = `<div class="nearby-list">${stops
      .map((st) => {
        const nextHtml = (st.next_buses ?? [])
          .slice(0, 3)
          .map(
            (b) => `
          <div class="mini-arrival">
            <span class="route-badge">${escapeHtml(b.route_no)}</span>
            ${etaBadgeHtml(b.eta_seconds, b.eta_label)}
          </div>`
          )
          .join("");
        return `
        <button type="button" class="nearby-card" data-sid="${escapeHtml(st.stop_id)}">
          <div class="nearby-top">
            <strong>${escapeHtml(localizedStopName(st.stop_name, st.stop_name_kn))}</strong>
            <span class="dist-pill">${st.distance_m} m</span>
          </div>
          <div class="nearby-next">${nextHtml || `<span class="sheet-meta">${escapeHtml(t("stop_no_arrivals"))}</span>`}</div>
        </button>`;
      })
      .join("")}</div>`;

    body.querySelectorAll<HTMLElement>("[data-sid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const st = stops.find((x) => x.stop_id === btn.dataset.sid);
        if (st) {
          this.onSelectStop({
            id: st.stop_id,
            name: st.stop_name,
            name_kn: st.stop_name_kn,
            lat: st.lat,
            lon: st.lon,
          });
        }
      });
    });
  }
}
