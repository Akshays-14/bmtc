import { fetchRouteDetail, fetchRouteLive } from "../api/client";
import { getLang, localizedStopName, t } from "../i18n";
import type { SelectedStop } from "../map/stopsLayer";
import { isFavoriteRoute, toggleFavoriteRoute } from "../state/storage";
import type { RouteDetailResponse, RouteLiveResponse } from "../types/api";
import { BUS_TYPE_META } from "../types/bus";
import { cartoonIcon, escapeHtml, etaBadgeHtml } from "./helpers";

export interface RouteSheetCallbacks {
  onRouteLoaded: (detail: RouteDetailResponse, directionId: number, explicitDirection?: boolean) => void;
  onSelectStop: (stop: SelectedStop) => void;
  onClose: () => void;
  onFavoritesChanged: () => void;
  onStaleChange: (stale: boolean, ageSeconds: number | null) => void;
}

export class RouteSheetController {
  private el: HTMLElement;
  private callbacks: RouteSheetCallbacks;
  private detail: RouteDetailResponse | null = null;
  private live: RouteLiveResponse | null = null;
  private activeDir = 0;
  private activeSubTab: "stops" | "timetable" = "stops";
  private highlightStopId: string | null = null;
  private visibleRowLimit = 45;
  private abortCtrl: AbortController | null = null;
  private liveTimer: number | null = null;

  constructor(callbacks: RouteSheetCallbacks) {
    this.el = document.getElementById("route-sheet") as HTMLElement;
    this.callbacks = callbacks;
  }

  async show(routeId: string, highlightStopId?: string | null): Promise<void> {
    this.stopTimer();
    this.highlightStopId = highlightStopId ?? null;
    this.visibleRowLimit = 45;
    if (this.abortCtrl) this.abortCtrl.abort();
    const ctrl = new AbortController();
    this.abortCtrl = ctrl;

    this.el.innerHTML = `
      <div class="sheet-header">
        <div class="sheet-title-wrap"><h2>${escapeHtml(t("loading"))}</h2></div>
        <button type="button" class="icon-btn" id="route-close-btn">&#10005;</button>
      </div>
    `;
    this.el.classList.remove("hidden");
    this.el.querySelector("#route-close-btn")?.addEventListener("click", () => this.hide());

    try {
      const [detail, live] = await Promise.all([
        fetchRouteDetail(routeId, undefined, ctrl.signal),
        fetchRouteLive(routeId, ctrl.signal).catch(() => null),
      ]);
      if (ctrl.signal.aborted) return;
      this.detail = detail;
      this.live = live;
      this.activeDir = detail.directions?.[0]?.direction_id ?? 0;
      if (live) {
        this.callbacks.onStaleChange(live.stale, live.age_seconds);
      }
      this.callbacks.onRouteLoaded(detail, this.activeDir, false);
      this.render();
      this.liveTimer = window.setInterval(() => {
        if (!document.hidden && this.detail) {
          void this.refreshLive();
        }
      }, 10000);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      this.el.innerHTML = `
        <div class="sheet-header">
          <div class="sheet-title-wrap"><h2>Route</h2></div>
          <button type="button" class="icon-btn" id="route-close-btn">&#10005;</button>
        </div>
        <div class="sheet-body"><div class="placeholder-box">${escapeHtml(
          err instanceof Error ? err.message : "Failed to load route"
        )}</div></div>
      `;
      this.el.querySelector("#route-close-btn")?.addEventListener("click", () => this.hide());
    }
  }

  reopenCurrent(): void {
    if (this.detail) {
      this.el.classList.remove("hidden");
      this.render();
    }
  }

  hide(): void {
    this.stopTimer();
    this.el.classList.add("hidden");
    this.el.classList.remove("is-expanded");
  }

  private stopTimer(): void {
    if (this.liveTimer !== null) {
      window.clearInterval(this.liveTimer);
      this.liveTimer = null;
    }
  }

  private async refreshLive(): Promise<void> {
    if (!this.detail) return;
    try {
      const live = await fetchRouteLive(this.detail.route_id);
      this.live = live;
      this.callbacks.onStaleChange(live.stale, live.age_seconds);
      if (!this.el.classList.contains("hidden")) {
        this.render();
      }
    } catch {
      // Non-fatal
    }
  }

  private render(): void {
    const d = this.detail;
    if (!d) return;
    const dirs = d.directions ?? [];
    const curDir =
      dirs.find((x) => x.direction_id === this.activeDir) ?? dirs[0];
    const fav = isFavoriteRoute(d.route_id);
    const liveBuses = this.live?.buses ?? [];
    const liveCount = this.live?.count ?? 0;

    // Map live bus next_stop_id -> vehicle_no for stop-wise timeline indicator
    const busAtStop: Record<string, string[]> = {};
    for (const lb of liveBuses) {
      if (lb.next_stop_id && (lb.direction_id === null || lb.direction_id === undefined || lb.direction_id === this.activeDir)) {
        busAtStop[lb.next_stop_id] = busAtStop[lb.next_stop_id] || [];
        busAtStop[lb.next_stop_id].push(lb.vehicle_no);
      }
    }

    const dirTabsHtml = dirs
      .map(
        (dir) => `
      <button type="button" class="seg-btn ${dir.direction_id === this.activeDir ? "is-active" : ""}" data-dir-id="${dir.direction_id}">
        ${escapeHtml(dir.direction_id === 0 ? t("route_up") : t("route_down"))}: ${escapeHtml(dir.headsign || dir.label)}
      </button>`
      )
      .join("");

    const variantsHtml =
      d.variants && d.variants.length > 1
        ? `<div class="variant-pills-wrap">
            <div class="sub-section-title">${escapeHtml(t("route_variants"))} (${d.variants.length})</div>
            <div class="variant-pills-row">
              ${d.variants
                .slice(0, 6)
                .map((v) => {
                  const isCur = v.route_id === d.route_id;
                  const metaHint = isCur && curDir
                    ? `${curDir.stops.length} stops · ${dirs.reduce((a, x) => a + x.trip_count, 0)}/day`
                    : v.route_long_name || v.route_short_name;
                  return `<button type="button" class="variant-pill-card ${isCur ? "is-active" : ""}" data-var-rid="${escapeHtml(v.route_id)}">
                    <strong>${escapeHtml(v.route_short_name)}</strong>
                    <span>${escapeHtml(metaHint)}</span>
                  </button>`;
                })
                .join("")}
            </div>
          </div>`
        : "";

    const summaryHtml = curDir
      ? `<div class="meta-grid">
          <span>${escapeHtml(t("route_first_bus"))}: <strong>${escapeHtml(curDir.first_bus || "—")}</strong></span>
          <span>${escapeHtml(t("route_last_bus"))}: <strong>${escapeHtml(curDir.last_bus || "—")}</strong></span>
          <span>${curDir.frequency_min ? escapeHtml(t("route_freq", { m: curDir.frequency_min })) : "—"}</span>
          <span><strong>${escapeHtml(t("route_live_buses", { n: liveCount }))}</strong></span>
        </div>`
      : "";

    const stopEtas = this.live?.stop_etas ?? {};
    const allBusPositions = this.live?.bus_positions ?? [];
    const dirBunching = (this.live?.bunching_pairs ?? []).filter(
      (bp) => bp.direction_id === null || bp.direction_id === undefined || bp.direction_id === this.activeDir
    );
    const bunchingHtml =
      dirBunching.length > 0
        ? `<div class="banner banner-warn">${escapeHtml(
            t("bunching_hint", {
              n: dirBunching.length + 1,
              dir: this.activeDir === 0 ? t("route_up") : t("route_down"),
            })
          )} (${escapeHtml(dirBunching.map((x) => `${x.vehicles[0]}↔${x.vehicles[1]} ${x.distance_m}m`).join(", "))})</div>`
        : "";

    let contentHtml = "";
    if (this.activeSubTab === "stops") {
      const goingDir = dirs[0];
      const backDir = dirs.length > 1 ? dirs[1] : null;
      const goingStops = goingDir?.stops ?? d.stops;
      const backStops = backDir?.stops ?? [];
      const rowCount = Math.max(goingStops.length, backStops.length);
      const isLoop =
        goingStops.length >= 3 &&
        goingStops[0].stop_id === goingStops[goingStops.length - 1].stop_id;

      // Align COMING BACK stops row-by-row (flipped if reverse order starts from going's destination, else zip index)
      const backAligned =
        backStops.length > 0 &&
        goingStops.length > 0 &&
        backStops[0].stop_id !== goingStops[0].stop_id
          ? [...backStops].reverse()
          : backStops;

      const busMapForDir = (dirId: number) => {
        const out: Record<number, typeof allBusPositions> = {};
        for (const bp of allBusPositions) {
          if (bp.direction_id !== null && bp.direction_id !== undefined && bp.direction_id !== dirId) {
            continue;
          }
          const k = bp.nearest_stop_sequence ?? bp.next_stop_sequence;
          if (k !== null && k !== undefined) {
            out[k] = out[k] || [];
            out[k].push(bp);
          }
        }
        return out;
      };
      const goingBusesBySeq = busMapForDir(goingDir?.direction_id ?? 0);
      const backBusesBySeq = backDir ? busMapForDir(backDir.direction_id) : {};

      const renderCellStop = (
        st: typeof goingStops[number] | undefined,
        busesHere: typeof allBusPositions,
        idx: number,
        totalLen: number,
        dirArrow: "▼" | "▲",
        side: "going" | "back",
      ): string => {
        if (!st) return `<div class="trd-cell trd-empty"></div>`;
        const isTerminal = idx === 0 || idx === totalLen - 1;
        const isCurStop = Boolean(this.highlightStopId && st.stop_id === this.highlightStopId);
        const eta = stopEtas[st.stop_id];
        const busChips = busesHere
          .slice(0, 3)
          .map((bp) => {
            const col = (BUS_TYPE_META[bp.bus_type] ?? BUS_TYPE_META.unknown).color;
            const etaMin = bp.next_stop_eta_seconds !== null ? `${Math.max(1, Math.round(bp.next_stop_eta_seconds / 60))}m` : "";
            return `<span class="trd-bus-pill ${bp.stale_fix ? "is-stale" : ""}" style="border-color:${col}">
              ${cartoonIcon("ic-bus-side", 12)} <span>${dirArrow}</span> <strong>${escapeHtml(bp.vehicle_no.slice(-4))}</strong>${etaMin ? ` <small>${etaMin}</small>` : ""}
            </span>`;
          })
          .join("");
        return `
          <div class="trd-cell trd-${side} ${isTerminal ? "is-terminal" : ""} ${isCurStop ? "is-highlighted" : ""}">
            <button type="button" class="trd-stop-btn" data-stop-id="${escapeHtml(st.stop_id)}" title="${escapeHtml(st.stop_name)}">
              ${side === "going" ? `<span class="trd-stop-name">${escapeHtml(localizedStopName(st.stop_name, st.stop_name_kn))}</span>` : ""}
              <span class="trd-rail-col">
                <span class="trd-dot ${isTerminal ? "is-term" : ""} ${isCurStop ? "is-hl" : ""}">${isTerminal ? (idx === 0 ? "S" : "E") : ""}</span>
                <span class="trd-line"></span>
              </span>
              ${side === "back" ? `<span class="trd-stop-name">${escapeHtml(localizedStopName(st.stop_name, st.stop_name_kn))}</span>` : ""}
            </button>
            ${eta ? `<div class="trd-eta-mini">${etaBadgeHtml(eta.eta_seconds, eta.eta_label)}</div>` : ""}
            ${busChips ? `<div class="trd-bus-row">${busChips}</div>` : ""}
          </div>
        `;
      };

      const renderLimit = Math.min(rowCount, this.visibleRowLimit);
      const rowsHtml: string[] = [];
      for (let i = 0; i < renderLimit; i++) {
        const gs = goingStops[i];
        const bs = backAligned[i];
        const gBuses = gs ? goingBusesBySeq[gs.stop_sequence] ?? [] : [];
        const bBuses = bs ? backBusesBySeq[bs.stop_sequence] ?? [] : [];
        rowsHtml.push(`
          <div class="trd-row">
            ${renderCellStop(gs, gBuses, i, goingStops.length, "▼", "going")}
            ${backDir ? renderCellStop(bs, bBuses, i, backAligned.length, "▲", "back") : ""}
          </div>
        `);
      }

      const moreStopsBtn =
        renderLimit < rowCount
          ? `<button type="button" class="chip-btn full-btn" id="trd-load-more-btn">Show more stops (${rowCount - renderLimit} remaining)</button>`
          : "";

      const modeHint = !backDir
        ? `<div class="sheet-meta">${isLoop ? "Loop circular route — single direction diagram" : "One-way service — single direction diagram"}</div>`
        : "";

      const headerTitle = curDir?.headsign || goingDir?.label || d.route_short_name;
      contentHtml = `
        ${bunchingHtml}
        ${modeHint}
        <div class="trd-wrap ${backDir ? "is-two-col" : "is-one-col"}">
          <div class="trd-col-headers">
            <div class="trd-hdr trd-hdr-going">${escapeHtml(t("route_going"))} ▼ <small>(${goingDir?.trip_count ?? 0}/day)</small></div>
            ${backDir ? `<div class="trd-hdr trd-hdr-back">${escapeHtml(t("route_coming_back"))} ▲ <small>(${backDir.trip_count}/day)</small></div>` : ""}
          </div>
          <div class="trd-hub-banner">${escapeHtml(headerTitle)}</div>
          <div class="trd-rows">${rowsHtml.join("")}</div>
          ${moreStopsBtn}
        </div>
      `;
    } else {
      const deps = curDir?.departures ?? [];
      contentHtml = deps.length
        ? `<div class="tt-grid">${deps
            .map((tm) => `<span class="tt-chip">${escapeHtml(tm)}</span>`)
            .join("")}</div>`
        : `<div class="placeholder-box">${escapeHtml(t("tt_empty"))}</div>`;
    }

    const useKn = getLang() === "kn" && Boolean(d.route_long_name_kn);
    const routeTitle = useKn && d.route_long_name_kn ? d.route_long_name_kn : d.route_long_name || d.route_short_name;

    this.el.innerHTML = `
      <div class="sheet-header">
        <div class="sheet-title-wrap">
          <div class="bus-title-row">
            <span class="route-badge">${escapeHtml(d.route_short_name)}</span>
            <h2>${escapeHtml(routeTitle)}</h2>
          </div>
          ${d.route_desc ? `<p class="sheet-meta">${escapeHtml(d.route_desc)}</p>` : ""}
          ${useKn && d.route_long_name_kn_derived ? `<p class="sheet-meta">${escapeHtml(t("route_kn_derived"))}</p>` : ""}
        </div>
        <div class="sheet-actions">
          <button type="button" class="chip-btn" id="route-snap-btn" aria-label="${escapeHtml(t("snap_toggle"))}">&#8693;</button>
          <button type="button" class="chip-btn" id="route-fav-btn">${fav ? "&#9733;" : "&#9734;"}</button>
          <button type="button" class="icon-btn" id="route-close-btn">&#10005;</button>
        </div>
      </div>
      <div class="sheet-body sheet-scroll">
        ${variantsHtml}
        <div class="seg-row">${dirTabsHtml}</div>
        ${summaryHtml}
        <div class="seg-row">
          <button type="button" class="seg-btn ${this.activeSubTab === "stops" ? "is-active" : ""}" data-subtab="stops">${escapeHtml(t("route_stops_tab"))}</button>
          <button type="button" class="seg-btn ${this.activeSubTab === "timetable" ? "is-active" : ""}" data-subtab="timetable" id="route-timings-toggle">Show route timings</button>
        </div>
        ${contentHtml}
      </div>
    `;

    this.el.querySelector("#route-snap-btn")?.addEventListener("click", () => {
      this.el.classList.toggle("is-expanded");
    });
    this.el.querySelector("#route-close-btn")?.addEventListener("click", () => {
      this.hide();
      this.callbacks.onClose();
    });

    this.el.querySelector("#route-fav-btn")?.addEventListener("click", () => {
      toggleFavoriteRoute({
        route_id: d.route_id,
        route_short_name: d.route_short_name,
        route_long_name: d.route_long_name,
      });
      this.callbacks.onFavoritesChanged();
      this.render();
    });

    this.el.querySelectorAll<HTMLElement>("[data-var-rid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.varRid;
        if (val) void this.show(val, this.highlightStopId);
      });
    });

    this.el.querySelector("#trd-load-more-btn")?.addEventListener("click", () => {
      this.visibleRowLimit += 60;
      this.render();
    });

    this.el.querySelectorAll<HTMLElement>("[data-dir-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.activeDir = Number(btn.dataset.dirId ?? 0);
        this.callbacks.onRouteLoaded(d, this.activeDir, true);
        this.render();
      });
    });

    this.el.querySelectorAll<HTMLElement>("[data-subtab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.activeSubTab = btn.dataset.subtab === "timetable" ? "timetable" : "stops";
        this.render();
      });
    });

    const allDirStops = dirs.flatMap((x) => x.stops);
    this.el.querySelectorAll<HTMLElement>("[data-stop-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sid = btn.dataset.stopId;
        const found = allDirStops.find((s) => s.stop_id === sid) || d.stops.find((s) => s.stop_id === sid);
        if (found) {
          this.hide();
          this.callbacks.onSelectStop({
            id: found.stop_id,
            name: found.stop_name,
            name_kn: found.stop_name_kn,
            lat: found.lat,
            lon: found.lon,
          });
        }
      });
    });
  }
}
