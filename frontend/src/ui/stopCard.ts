import { fetchStopArrivals } from "../api/client";
import { localizedStopName, t } from "../i18n";
import type { SelectedStop } from "../map/stopsLayer";
import {
  isFavoriteStop,
  isWatchedStop,
  toggleFavoriteStop,
  toggleWatchedStop,
} from "../state/storage";
import type { StopArrivalsResponse, StopSearchItem } from "../types/api";
import { busTypeBadgeHtml, escapeHtml, etaBadgeHtml } from "./helpers";
import type { StopSearchAction } from "./searchBar";

export interface StopSheetCallbacks {
  onSelectRoute: (routeId: string) => void;
  onStopAction: (stop: StopSearchItem, action: StopSearchAction, firstRouteId?: string) => void;
  onFavoritesChanged: () => void;
  onStaleChange: (stale: boolean, ageSeconds: number | null) => void;
}

export class StopCardController {
  private cardEl: HTMLElement;
  private callbacks: StopSheetCallbacks;
  private activeStop: SelectedStop | null = null;
  private lastData: StopArrivalsResponse | null = null;
  private refreshTimer: number | null = null;
  private abortCtrl: AbortController | null = null;

  constructor(callbacks: StopSheetCallbacks) {
    this.cardEl = document.getElementById("stop-card") as HTMLElement;
    this.callbacks = callbacks;
  }

  show(stop: SelectedStop): void {
    this.activeStop = stop;
    this.lastData = null;
    this.stopRefresh();
    this.renderLoading(stop);
    this.cardEl.classList.remove("hidden");
    void this.loadArrivals();
    this.refreshTimer = window.setInterval(() => {
      if (!document.hidden && this.activeStop) {
        void this.loadArrivals();
      }
    }, 10000);
  }

  hide(): void {
    this.stopRefresh();
    this.activeStop = null;
    this.cardEl.classList.add("hidden");
    this.cardEl.classList.remove("is-expanded");
  }

  rerenderIfVisible(): void {
    if (this.activeStop && !this.cardEl.classList.contains("hidden")) {
      void this.loadArrivals();
    }
  }

  private stopRefresh(): void {
    if (this.refreshTimer !== null) {
      window.clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.abortCtrl) {
      this.abortCtrl.abort();
      this.abortCtrl = null;
    }
  }

  private toStopItem(stop: SelectedStop): StopSearchItem {
    return {
      stop_id: stop.id,
      stop_code: this.lastData?.stop.stop_code ?? "",
      stop_name: stop.name,
      stop_name_kn: stop.name_kn,
      lat: stop.lat,
      lon: stop.lon,
    };
  }

  private actionBarHtml(): string {
    return `
      <div class="stop-actions-row">
        <button type="button" class="act-pill act-pill-primary" data-stop-act="directions">${escapeHtml(t("act_directions"))}</button>
        <button type="button" class="act-pill" data-stop-act="from">${escapeHtml(t("act_from_here"))}</button>
        <button type="button" class="act-pill" data-stop-act="to">${escapeHtml(t("act_to_here"))}</button>
        <button type="button" class="act-pill" data-stop-act="fare">${escapeHtml(t("act_fare"))}</button>
        <button type="button" class="act-pill" data-stop-act="timetable">${escapeHtml(t("act_timetable"))}</button>
        <button type="button" class="act-pill" data-stop-act="arrivals">${escapeHtml(t("act_arrivals"))}</button>
      </div>
    `;
  }

  private renderLoading(stop: SelectedStop): void {
    const title = localizedStopName(stop.name, stop.name_kn);
    const fav = isFavoriteStop(stop.id);
    this.cardEl.innerHTML = `
      <div class="sheet-header">
        <div class="sheet-title-wrap">
          <h2>${escapeHtml(title)}</h2>
          <p class="sheet-meta">ID: ${escapeHtml(stop.id)}</p>
        </div>
        <div class="sheet-actions">
          <button type="button" class="chip-btn" id="stop-snap-btn" aria-label="${escapeHtml(t("snap_toggle"))}">&#8693;</button>
          <button type="button" class="chip-btn" id="stop-fav-btn">${fav ? "&#9733;" : "&#9734;"} ${escapeHtml(t(fav ? "stop_saved_fav" : "stop_save_fav"))}</button>
          <button type="button" class="icon-btn" id="stop-close-btn" aria-label="${escapeHtml(t("close"))}">&#10005;</button>
        </div>
      </div>
      ${this.actionBarHtml()}
      <div class="sheet-body"><div class="placeholder-box">${escapeHtml(t("loading"))}</div></div>
    `;
    this.bindHeaderActions(stop);
  }

  private bindHeaderActions(stop: SelectedStop): void {
    this.cardEl
      .querySelector("#stop-snap-btn")
      ?.addEventListener("click", () => {
        this.cardEl.classList.toggle("is-expanded");
      });
    this.cardEl
      .querySelector("#stop-close-btn")
      ?.addEventListener("click", () => this.hide());
    this.cardEl
      .querySelector("#stop-fav-btn")
      ?.addEventListener("click", () => {
        const nowFav = toggleFavoriteStop({
          stop_id: stop.id,
          stop_name: stop.name,
          stop_name_kn: stop.name_kn,
          lat: stop.lat,
          lon: stop.lon,
        });
        const btn = this.cardEl.querySelector("#stop-fav-btn");
        if (btn) {
          btn.innerHTML = `${nowFav ? "&#9733;" : "&#9734;"} ${escapeHtml(t(nowFav ? "stop_saved_fav" : "stop_save_fav"))}`;
        }
        this.callbacks.onFavoritesChanged();
      });
    this.cardEl
      .querySelector("#stop-watch-btn")
      ?.addEventListener("click", () => {
        const nowWatched = toggleWatchedStop({
          stop_id: stop.id,
          stop_name: stop.name,
          stop_name_kn: stop.name_kn,
          lat: stop.lat,
          lon: stop.lon,
        });
        const btn = this.cardEl.querySelector("#stop-watch-btn");
        if (btn) {
          btn.textContent = t(nowWatched ? "watching_stop" : "watch_stop");
          btn.classList.toggle("is-active-soft", nowWatched);
        }
        this.callbacks.onFavoritesChanged();
      });

    this.cardEl.querySelectorAll<HTMLElement>("[data-stop-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.dataset.stopAct as StopSearchAction;
        if (act === "arrivals") {
          void this.loadArrivals();
          return;
        }
        const firstRouteId = this.lastData?.routes?.[0]?.route_id;
        this.hide();
        this.callbacks.onStopAction(this.toStopItem(stop), act, firstRouteId);
      });
    });
  }

  private async loadArrivals(): Promise<void> {
    if (!this.activeStop) return;
    if (this.abortCtrl) this.abortCtrl.abort();
    const ctrl = new AbortController();
    this.abortCtrl = ctrl;
    const stop = this.activeStop;
    try {
      const data = await fetchStopArrivals(stop.id, ctrl.signal);
      if (ctrl.signal.aborted || !this.activeStop) return;
      this.lastData = data;
      this.callbacks.onStaleChange(data.stale, data.age_seconds);
      this.renderData(data);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      const body = this.cardEl.querySelector(".sheet-body");
      if (body) {
        body.innerHTML = `<div class="placeholder-box">${escapeHtml(
          err instanceof Error ? err.message : "Failed to load stop arrivals"
        )}</div>`;
      }
    }
  }

  private renderData(data: StopArrivalsResponse): void {
    const updatedStop: SelectedStop = {
      id: data.stop.stop_id,
      name: data.stop.stop_name,
      name_kn: data.stop.stop_name_kn,
      lat: data.stop.lat,
      lon: data.stop.lon,
    };
    const title = localizedStopName(updatedStop.name, updatedStop.name_kn);
    const subKn =
      updatedStop.name_kn && title !== updatedStop.name
        ? updatedStop.name
        : updatedStop.name_kn || "";
    const fav = isFavoriteStop(updatedStop.id);
    const watched = isWatchedStop(updatedStop.id);

    const routesHtml = data.routes
      .slice(0, 18)
      .map(
        (r) =>
          `<button type="button" class="route-pill-btn" data-route-id="${escapeHtml(r.route_id)}">${escapeHtml(r.route_short_name)}</button>`
      )
      .join("");

    const arrivalsHtml =
      data.arrivals.length === 0
        ? `<div class="placeholder-box">${escapeHtml(t("stop_no_arrivals"))}</div>`
        : data.arrivals
            .map(
              (a) => {
                const stopsTxt =
                  a.stops_away === 1
                    ? t("stop_away_1")
                    : a.stops_away && a.stops_away > 1
                      ? t("stops_away", { n: a.stops_away })
                      : "";
                const distTxt =
                  a.distance_along_m !== null && a.distance_along_m !== undefined
                    ? a.distance_along_m >= 1000
                      ? `${(a.distance_along_m / 1000).toFixed(1)} km`
                      : `${a.distance_along_m} m`
                    : "";
                const awayInfo = [stopsTxt, distTxt].filter(Boolean).join(" · ");
                return `
          <button type="button" class="arrival-row" data-route-id="${escapeHtml(a.route_id || "")}">
            <div class="arrival-left">
              <span class="route-badge">${escapeHtml(a.route_no)}</span>
              <div class="arrival-text">
                <span class="arrival-dest">${escapeHtml(a.headsign || a.route_long_name || a.route_no)}</span>
                <span class="arrival-sub">${busTypeBadgeHtml(a.bus_type)}${a.vehicle_no ? ` &middot; ${escapeHtml(a.vehicle_no)}` : ""}${awayInfo ? ` &middot; ${escapeHtml(awayInfo)}` : ""}</span>
              </div>
            </div>
            <div class="arrival-right">
              ${etaBadgeHtml(a.eta_seconds, a.eta_label)}
            </div>
          </button>`;
              }
            )
            .join("");

    this.cardEl.innerHTML = `
      <div class="sheet-header">
        <div class="sheet-title-wrap">
          <h2>${escapeHtml(title)}</h2>
          <p class="sheet-meta">${subKn ? `${escapeHtml(subKn)} &middot; ` : ""}ID: ${escapeHtml(updatedStop.id)}${data.stop.stop_code ? ` (${escapeHtml(data.stop.stop_code)})` : ""}</p>
        </div>
        <div class="sheet-actions">
          <button type="button" class="chip-btn ${watched ? "is-active-soft" : ""}" id="stop-watch-btn">${escapeHtml(t(watched ? "watching_stop" : "watch_stop"))}</button>
          <button type="button" class="chip-btn" id="stop-snap-btn" aria-label="${escapeHtml(t("snap_toggle"))}">&#8693;</button>
          <button type="button" class="chip-btn" id="stop-fav-btn">${fav ? "&#9733;" : "&#9734;"} ${escapeHtml(t(fav ? "stop_saved_fav" : "stop_save_fav"))}</button>
          <button type="button" class="icon-btn" id="stop-close-btn" aria-label="${escapeHtml(t("close"))}">&#10005;</button>
        </div>
      </div>
      ${this.actionBarHtml()}
      <div class="sheet-body sheet-scroll">
        <div class="sub-section-title">${escapeHtml(t("stop_routes_serving"))} (${data.routes.length})</div>
        <div class="route-pills-wrap">${routesHtml || "-"}</div>
        <div class="sub-section-title">${escapeHtml(t("stop_upcoming"))}</div>
        <div class="arrivals-list">${arrivalsHtml}</div>
      </div>
    `;

    this.bindHeaderActions(updatedStop);
    this.cardEl.querySelectorAll<HTMLElement>("[data-route-id]").forEach((el) => {
      el.addEventListener("click", () => {
        const rid = el.dataset.routeId;
        if (rid) {
          this.hide();
          this.callbacks.onSelectRoute(rid);
        }
      });
    });
  }
}
