import { fetchBusDetail } from "../api/client";
import { APP_CONFIG } from "../config";
import { getLang, localizedStopName, t } from "../i18n";
import { formatPlateText, isElectricModelSeries, resolveDestinationLabel } from "../map/bus3dUtils";
import { getWatchedBus, pushRecentBus, setWatchedBus } from "../state/storage";
import type { BusDetailResponse } from "../types/api";
import { BUS_TYPE_META } from "../types/bus";
import { escapeHtml, etaBadgeHtml } from "./helpers";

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

  rerenderIfVisible(): void {
    if (this.currentBus && !this.el.classList.contains("hidden")) {
      this.render(this.currentBus);
    }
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
    const plateLabel = b.plate_formatted || formatPlateText(b.vehicle_no);
    const gpsMin = Math.floor(ageS / 60);
    const gpsAgoLabel =
      gpsMin <= 0 ? (ageS <= 20 ? "GPS just now" : `GPS ${ageS}s ago`) : `GPS ${gpsMin} min ago`;
    const typeMeta = BUS_TYPE_META[b.bus_type] ?? BUS_TYPE_META.unknown;
    const statusWord =
      b.service_status === "waiting"
        ? "Waiting at terminus"
        : b.service_status === "out_of_service"
          ? "Not in passenger service"
          : "In service";
    const acWord = b.ac ? "AC" : "Non-AC";
    const rawFlagsDisplay = b.raw_flags || "none";
    const busColor = typeMeta.color || "#2563eb";
    const alsoList = res.also_on_route ?? [];
    const alsoCount = res.also_on_route_count ?? alsoList.length;
    const workings = res.workings_on_service ?? [];

    const alsoHtml =
      alsoList.length > 0
        ? `
          <div class="sub-section-title">${escapeHtml(t("bus_also_on_route"))} (${alsoCount})</div>
          <div class="also-route-strip">
            ${alsoList
              .map(
                (o) => `
              <button type="button" class="also-bus-card" data-also-veh="${escapeHtml(o.vehicle_no)}">
                <div class="also-bus-top"><strong>${escapeHtml(o.vehicle_no)}</strong>${o.eta_minutes !== null && o.eta_minutes !== undefined ? `<span class="also-eta">${o.eta_minutes} min</span>` : ""}</div>
                <div class="also-bus-dest">-> ${escapeHtml(o.destination || "On route")}</div>
              </button>`
              )
              .join("")}
          </div>`
        : "";

    const workingsHtml =
      workings.length > 0
        ? `
          <div class="sub-section-title">${workings.length} ${escapeHtml(t("bus_workings"))}</div>
          <div class="workings-list">
            ${workings
              .map(
                (w) => `
              <button type="button" class="working-row" data-work-rid="${escapeHtml(w.route_id)}" data-work-dir="${w.direction_id}">
                <span class="working-name">${escapeHtml(w.variant_name)}</span>
                <span class="working-meta">${w.stops_count} stops · ${w.trips_per_day}/day</span>
              </button>`
              )
              .join("")}
          </div>`
        : "";

    this.el.innerHTML = `
      <div class="sheet-header">
        <div class="sheet-title-wrap">
          <div class="bus-title-row">
            ${b.route_no ? `<span class="route-badge">${escapeHtml(b.route_no)}</span>` : ""}
            <span class="bus-dest-arrow">-&gt; ${escapeHtml(destLabel)}</span>
          </div>
          <div class="bus-plate-row">
            <span class="plate-badge">${escapeHtml(plateLabel)}</span>
            <span class="gps-age-pill ${b.stale_fix ? "tag-warn" : ""}">${escapeHtml(gpsAgoLabel)}</span>
          </div>
        </div>
        <button type="button" class="icon-btn" id="bus-close-btn">&#10005;</button>
      </div>
      <div class="sheet-body sheet-scroll">
        <div class="bus-model-hero">
          <svg class="bus-hero-svg" viewBox="0 0 120 48" width="96" height="38" aria-hidden="true">
            <rect x="6" y="8" width="108" height="28" rx="6" fill="${escapeHtml(busColor)}" stroke="#0f172a" stroke-width="2.5"/>
            <rect x="14" y="13" width="22" height="10" rx="2" fill="#dbeafe" stroke="#0f172a" stroke-width="1.5"/>
            <rect x="40" y="13" width="22" height="10" rx="2" fill="#dbeafe" stroke="#0f172a" stroke-width="1.5"/>
            <rect x="66" y="13" width="22" height="10" rx="2" fill="#dbeafe" stroke="#0f172a" stroke-width="1.5"/>
            <rect x="92" y="13" width="16" height="14" rx="2" fill="#bfdbfe" stroke="#0f172a" stroke-width="1.5"/>
            <circle cx="30" cy="37" r="6" fill="#1e293b" stroke="#cbd5e1" stroke-width="2"/>
            <circle cx="90" cy="37" r="6" fill="#1e293b" stroke="#cbd5e1" stroke-width="2"/>
          </svg>
          <div class="bus-hero-info">
            <div><strong>${escapeHtml(typeMeta.label)}</strong> · ${escapeHtml(acWord)} · ${escapeHtml(statusWord)}</div>
            <div class="sheet-meta">${
              b.model_verified
                ? `3D model: ${escapeHtml(b.model_id || "bus")} (by registration series)`
                : `${escapeHtml(t("bus_illustrative_model"))}${b.model_id ? ` · ${escapeHtml(b.model_id)}` : ""}`
            }</div>
            <div class="sheet-meta">${escapeHtml(t("bus_speed"))}: <strong>${escapeHtml(speedStr)}</strong>${b.depot ? ` · Depot: <strong>${escapeHtml(b.depot)}</strong>` : ""}</div>
          </div>
        </div>

        <details class="why-type-box">
          <summary>${escapeHtml(t("bus_why_type"))}</summary>
          <div class="why-type-grid">
            <span>Service family: <strong>${escapeHtml(b.service_family || "regular")}</strong></span>
            <span>Powertrain: <strong>${escapeHtml(
              b.powertrain && b.powertrain !== "not marked"
                ? b.powertrain
                : b.model_verified && isElectricModelSeries(b.model_id)
                  ? "electric (by registration series)"
                  : "not marked"
            )}</strong></span>
            <span>Low floor: <strong>${escapeHtml(b.low_floor || "not marked")}</strong></span>
            <span>Raw flags: <code>${escapeHtml(rawFlagsDisplay)}</code></span>
            <span>Model rule: <strong>${escapeHtml(b.model_evidence || "service_default")}</strong></span>
          </div>
        </details>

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
        ${alsoHtml}
        ${workingsHtml}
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
    this.el.querySelectorAll<HTMLElement>("[data-also-veh]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const veh = btn.dataset.alsoVeh;
        if (veh) void this.show(veh);
      });
    });
    this.el.querySelectorAll<HTMLElement>("[data-work-rid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rid = btn.dataset.workRid;
        if (rid) {
          this.hide();
          this.callbacks.onOpenRoute(rid);
        }
      });
    });
  }
}
