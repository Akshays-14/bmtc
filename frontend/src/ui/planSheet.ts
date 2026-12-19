import {
  fetchDirectRoutes,
  fetchPlan,
  searchStopsAndRoutes,
  type PlanQueryOptions,
} from "../api/client";
import { APP_CONFIG } from "../config";
import { formatEtaText, localizedStopName, t } from "../i18n";
import { evaluatePlanDelayAndRerank } from "../map/focusFilter";
import { getLastUserCoords } from "../map/userLocation";
import {
  getFavoriteStops,
  getHomePlace,
  getRecentTrips,
  getWorkPlace,
  pushRecentTrip,
  type SavedStop,
} from "../state/storage";
import type {
  DirectRoutesResponse,
  PlanOption,
  PlanResponse,
  StopSearchItem,
} from "../types/api";
import {
  busTypeBadgeHtml,
  cartoonEmptyHtml,
  cartoonErrorHtml,
  cartoonIcon,
  drivingBusLoaderHtml,
  escapeHtml,
  etaBadgeHtml,
} from "./helpers";

export interface PlanSheetCallbacks {
  onShowOptionOnMap: (option: PlanOption, legIdx?: number) => void;
  onStartMapPick: (which: "from" | "to") => void;
  onRequestLocation: (cb: (coords: { lat: number; lon: number }) => void) => void;
  onOpenFare: (fromStop: StopSearchItem, toStop: StopSearchItem) => void;
  onGetMapCenter: () => [number, number];
  onPreviewStep?: (lat: number, lon: number, label: string) => void;
}

interface EndpointState {
  label: string;
  ref: string;
  stopObj?: StopSearchItem | null;
}

export class PlanSheetController {
  private el: HTMLElement;
  private callbacks: PlanSheetCallbacks;
  private fromVal: EndpointState = { label: "", ref: "", stopObj: null };
  private toVal: EndpointState = { label: "", ref: "", stopObj: null };
  private leaveNow = true;
  private arriveBy = false;
  private customTime = "";
  private sortBy: "fastest" | "fewest_transfers" | "least_walk" = "fastest";
  private acFilter: "all" | "ac" | "non_ac" = "all";
  private maxWalkM = 600;
  private maxTransfers = 1;
  private avoidOrdinary = false;
  private expandedStepsIdx: number | null = null;
  private lastResult: PlanResponse | null = null;
  private lastDirect: DirectRoutesResponse | null = null;
  private baselineFirstEtaSec: number | null = null;
  private delayAlertMsg: string | null = null;
  private abortCtrl: AbortController | null = null;

  constructor(callbacks: PlanSheetCallbacks) {
    this.el = document.getElementById("plan-sheet") as HTMLElement;
    this.callbacks = callbacks;
    const now = new Date();
    this.customTime = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  }

  show(): void {
    this.el.classList.remove("hidden");
    this.render();
  }

  hide(): void {
    this.el.classList.add("hidden");
    this.el.classList.remove("is-expanded");
  }

  openDirectionsTo(stop: StopSearchItem): void {
    const gps = getLastUserCoords();
    const center = this.callbacks.onGetMapCenter();
    const lat = gps?.lat ?? center[1] ?? APP_CONFIG.bengaluruCenter[1];
    const lon = gps?.lon ?? center[0] ?? APP_CONFIG.bengaluruCenter[0];
    this.fromVal = {
      label: gps ? t("plan_my_loc") : `${t("plan_my_loc")} (map)`,
      ref: `${lat.toFixed(5)},${lon.toFixed(5)}`,
      stopObj: null,
    };
    this.toVal = {
      label: localizedStopName(stop.stop_name, stop.stop_name_kn),
      ref: stop.stop_id,
      stopObj: stop,
    };
    this.lastResult = null;
    this.show();
    void this.runPlan();
  }

  openWithEndpoint(which: "from" | "to", stop: StopSearchItem): void {
    const item: EndpointState = {
      label: localizedStopName(stop.stop_name, stop.stop_name_kn),
      ref: stop.stop_id,
      stopObj: stop,
    };
    if (which === "from") this.fromVal = item;
    else this.toVal = item;
    this.lastResult = null;
    this.show();
    if (this.fromVal.ref && this.toVal.ref) {
      void this.runPlan();
    }
  }

  setPickedPoint(which: "from" | "to", lat: number, lon: number): void {
    const ref = `${lat.toFixed(5)},${lon.toFixed(5)}`;
    const label = `Pin (${lat.toFixed(4)}, ${lon.toFixed(4)})`;
    if (which === "from") this.fromVal = { label, ref, stopObj: null };
    else this.toVal = { label, ref, stopObj: null };
    this.lastResult = null;
    this.lastDirect = null;
    this.show();
    if (this.fromVal.ref && this.toVal.ref) {
      void this.runPlan();
    }
  }

  async openTripFromQuery(fromQuery: string, toQuery: string): Promise<void> {
    this.fromVal = { label: fromQuery, ref: fromQuery, stopObj: null };
    this.toVal = { label: toQuery, ref: toQuery, stopObj: null };
    this.lastResult = null;
    this.lastDirect = null;
    this.show();

    try {
      const [rFrom, rTo] = await Promise.all([
        fromQuery.includes(",") || fromQuery.startsWith("STOP")
          ? Promise.resolve(null)
          : searchStopsAndRoutes(fromQuery),
        toQuery.includes(",") || toQuery.startsWith("STOP")
          ? Promise.resolve(null)
          : searchStopsAndRoutes(toQuery),
      ]);
      if (rFrom && rFrom.stops.length > 0) {
        const s = rFrom.stops[0];
        this.fromVal = {
          label: localizedStopName(s.stop_name, s.stop_name_kn),
          ref: s.stop_id,
          stopObj: s,
        };
      }
      if (rTo && rTo.stops.length > 0) {
        const s = rTo.stops[0];
        this.toVal = {
          label: localizedStopName(s.stop_name, s.stop_name_kn),
          ref: s.stop_id,
          stopObj: s,
        };
      }
      this.render();
    } catch {
      // Backend _resolve_endpoint still resolves plain stop/alias strings cleanly
    }
    void this.runPlan();
  }

  restoreFromHash(hash: string): boolean {
    if (!hash.startsWith("#plan=")) return false;
    const qs = new URLSearchParams(hash.slice("#plan=".length));
    const f = qs.get("from");
    const to = qs.get("to");
    if (!f || !to) return false;
    this.fromVal = { label: qs.get("fl") || f, ref: f, stopObj: null };
    this.toVal = { label: qs.get("tl") || to, ref: to, stopObj: null };
    const when = qs.get("when");
    if (when) {
      this.leaveNow = false;
      this.customTime = when;
      this.arriveBy = qs.get("arrive") === "1";
    }
    const sort = qs.get("sort");
    if (sort === "fastest" || sort === "fewest_transfers" || sort === "least_walk") {
      this.sortBy = sort;
    }
    this.show();
    void this.runPlan();
    return true;
  }

  private buildDeepLinkUrl(): string {
    const qs = new URLSearchParams();
    qs.set("from", this.fromVal.ref);
    qs.set("to", this.toVal.ref);
    qs.set("fl", this.fromVal.label.slice(0, 48));
    qs.set("tl", this.toVal.label.slice(0, 48));
    if (!this.leaveNow && this.customTime) {
      qs.set("when", this.customTime);
      if (this.arriveBy) qs.set("arrive", "1");
    }
    qs.set("sort", this.sortBy);
    return `${window.location.origin}${window.location.pathname}#plan=${qs.toString()}`;
  }

  private render(): void {
    const home = getHomePlace();
    const work = getWorkPlace();
    const favs = getFavoriteStops();
    const recents = getRecentTrips();

    const quickPlaces: Array<{ tag: string; stop: SavedStop }> = [];
    if (home) quickPlaces.push({ tag: `${t("place_home")}: ${localizedStopName(home.stop_name, home.stop_name_kn)}`, stop: home });
    if (work) quickPlaces.push({ tag: `${t("place_work")}: ${localizedStopName(work.stop_name, work.stop_name_kn)}`, stop: work });
    for (const f of favs.slice(0, 4)) {
      if (home?.stop_id === f.stop_id || work?.stop_id === f.stop_id) continue;
      quickPlaces.push({ tag: `★ ${localizedStopName(f.stop_name, f.stop_name_kn)}`, stop: f });
    }

    const placesHtml = quickPlaces.length
      ? `<div class="recent-chips">
           ${quickPlaces
             .map(
               (p, idx) =>
                 `<button type="button" class="chip-btn quick-place-btn" data-pidx="${idx}">${escapeHtml(p.tag)}</button>`
             )
             .join("")}
         </div>`
      : "";

    const recentsHtml = recents.length
      ? `<div class="sub-section-title">${escapeHtml(t("plan_recent"))}</div>
         <div class="recent-chips">
           ${recents
             .map(
               (r, idx) =>
                 `<button type="button" class="chip-btn recent-trip-btn" data-ridx="${idx}">${escapeHtml(r.fromLabel)} &rarr; ${escapeHtml(r.toLabel)}</button>`
             )
             .join("")}
         </div>`
      : "";

    this.el.innerHTML = `
      <div class="sheet-header">
        <div class="sheet-title-wrap"><h2>${escapeHtml(t("plan_title"))}</h2></div>
        <div class="sheet-actions">
          <button type="button" class="chip-btn" id="plan-snap-btn" aria-label="${escapeHtml(t("snap_toggle"))}">&#8693;</button>
          <button type="button" class="icon-btn" id="plan-close-btn">&#10005;</button>
        </div>
      </div>
      <div class="sheet-body sheet-scroll">
        ${placesHtml}
        <div class="plan-form">
          <div class="plan-field-wrap">
            <input id="plan-from-inp" class="text-input" type="search" value="${escapeHtml(this.fromVal.label)}" placeholder="${escapeHtml(t("plan_from"))}" autocomplete="off" />
            <div class="field-actions">
              <button type="button" class="mini-btn" id="plan-from-gps">${escapeHtml(t("plan_my_loc"))}</button>
              <button type="button" class="mini-btn" id="plan-from-pick">${escapeHtml(t("plan_pick_map"))}</button>
            </div>
            <div id="plan-from-sug" class="inline-sugs hidden"></div>
          </div>

          <div class="plan-swap-row">
            <button type="button" class="chip-btn" id="plan-swap-btn">&#8645; ${escapeHtml(t("plan_swap"))}</button>
          </div>

          <div class="plan-field-wrap">
            <input id="plan-to-inp" class="text-input" type="search" value="${escapeHtml(this.toVal.label)}" placeholder="${escapeHtml(t("plan_to"))}" autocomplete="off" />
            <div class="field-actions">
              <button type="button" class="mini-btn" id="plan-to-pick">${escapeHtml(t("plan_pick_map"))}</button>
            </div>
            <div id="plan-to-sug" class="inline-sugs hidden"></div>
          </div>

          <div class="plan-time-row">
            <button type="button" class="seg-btn ${this.leaveNow ? "is-active" : ""}" id="plan-now-btn">${escapeHtml(t("plan_leave_now"))}</button>
            <button type="button" class="seg-btn ${!this.leaveNow && !this.arriveBy ? "is-active" : ""}" id="plan-dep-btn">${escapeHtml(t("plan_depart_at"))}</button>
            <button type="button" class="seg-btn ${!this.leaveNow && this.arriveBy ? "is-active" : ""}" id="plan-arr-btn">${escapeHtml(t("plan_arrive_by"))}</button>
            <input id="plan-time-inp" type="time" class="time-input ${this.leaveNow ? "hidden" : ""}" value="${escapeHtml(this.customTime)}" />
          </div>

          <div class="plan-sort-tabs" role="tablist">
            <button type="button" class="seg-btn ${this.sortBy === "fastest" ? "is-active" : ""}" data-plan-sort="fastest">${escapeHtml(t("sort_fastest"))}</button>
            <button type="button" class="seg-btn ${this.sortBy === "fewest_transfers" ? "is-active" : ""}" data-plan-sort="fewest_transfers">${escapeHtml(t("sort_fewest_transfers"))}</button>
            <button type="button" class="seg-btn ${this.sortBy === "least_walk" ? "is-active" : ""}" data-plan-sort="least_walk">${escapeHtml(t("sort_least_walk"))}</button>
          </div>

          <div class="plan-filter-chips">
            <button type="button" class="chip-btn ${this.acFilter === "all" ? "is-active" : ""}" data-plan-ac="all">${escapeHtml(t("filter_all"))}</button>
            <button type="button" class="chip-btn ${this.acFilter === "ac" ? "is-active" : ""}" data-plan-ac="ac">${cartoonIcon("ic-ac-snow", 13)} ${escapeHtml(t("plan_ac_only"))}</button>
            <button type="button" class="chip-btn ${this.acFilter === "non_ac" ? "is-active" : ""}" data-plan-ac="non_ac">${escapeHtml(t("plan_non_ac"))}</button>
            <button type="button" class="chip-btn ${this.maxWalkM === 900 ? "is-active" : ""}" id="plan-walk-btn">Walk ≤${this.maxWalkM}m</button>
            <button type="button" class="chip-btn ${this.avoidOrdinary ? "is-active" : ""}" id="plan-avoid-ord-btn">Skip Ordinary</button>
            <button type="button" class="chip-btn ${this.maxTransfers === 2 ? "is-active" : ""}" id="plan-more-opt-btn">${escapeHtml(t("plan_more_options"))}</button>
          </div>

          <button type="button" class="primary-btn full-btn" id="plan-go-btn">${cartoonIcon("ic-bus-side", 17)} ${escapeHtml(t("plan_find"))}</button>
        </div>

        ${recentsHtml}
        <div id="plan-direct" class="plan-direct-wrap"></div>
        <div id="plan-results" class="plan-results"></div>
      </div>
    `;

    this.el
      .querySelector("#plan-snap-btn")
      ?.addEventListener("click", () => {
        this.el.classList.toggle("is-expanded");
      });
    this.el.querySelector("#plan-close-btn")?.addEventListener("click", () => this.hide());
    this.bindStopAutocomplete("plan-from-inp", "plan-from-sug", "from");
    this.bindStopAutocomplete("plan-to-inp", "plan-to-sug", "to");

    this.el.querySelector("#plan-from-gps")?.addEventListener("click", () => {
      const gps = getLastUserCoords();
      if (gps) {
        this.fromVal = {
          label: t("plan_my_loc"),
          ref: `${gps.lat.toFixed(5)},${gps.lon.toFixed(5)}`,
          stopObj: null,
        };
        this.render();
        if (this.toVal.ref) void this.runPlan();
      } else {
        this.callbacks.onRequestLocation((coords) => {
          this.fromVal = {
            label: t("plan_my_loc"),
            ref: `${coords.lat.toFixed(5)},${coords.lon.toFixed(5)}`,
            stopObj: null,
          };
          this.render();
          if (this.toVal.ref) void this.runPlan();
        });
      }
    });

    this.el.querySelector("#plan-from-pick")?.addEventListener("click", () => {
      this.hide();
      this.callbacks.onStartMapPick("from");
    });
    this.el.querySelector("#plan-to-pick")?.addEventListener("click", () => {
      this.hide();
      this.callbacks.onStartMapPick("to");
    });

    this.el.querySelector("#plan-swap-btn")?.addEventListener("click", () => {
      const tmp = this.fromVal;
      this.fromVal = this.toVal;
      this.toVal = tmp;
      this.render();
      if (this.fromVal.ref && this.toVal.ref) {
        void this.runPlan();
      }
    });

    this.el.querySelector("#plan-now-btn")?.addEventListener("click", () => {
      this.leaveNow = true;
      this.arriveBy = false;
      this.render();
      if (this.fromVal.ref && this.toVal.ref) void this.runPlan();
    });
    this.el.querySelector("#plan-dep-btn")?.addEventListener("click", () => {
      this.leaveNow = false;
      this.arriveBy = false;
      this.render();
    });
    this.el.querySelector("#plan-arr-btn")?.addEventListener("click", () => {
      this.leaveNow = false;
      this.arriveBy = true;
      this.render();
    });
    this.el
      .querySelector<HTMLInputElement>("#plan-time-inp")
      ?.addEventListener("change", (e) => {
        this.customTime = (e.target as HTMLInputElement).value;
        if (this.fromVal.ref && this.toVal.ref) void this.runPlan();
      });

    this.el.querySelectorAll<HTMLElement>(".quick-place-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const entry = quickPlaces[Number(btn.dataset.pidx ?? 0)];
        if (!entry) return;
        const s = entry.stop;
        const asStop: StopSearchItem = {
          stop_id: s.stop_id,
          stop_code: "",
          stop_name: s.stop_name,
          stop_name_kn: s.stop_name_kn,
          lat: s.lat,
          lon: s.lon,
        };
        if (!this.fromVal.ref) {
          this.openDirectionsTo(asStop);
        } else {
          this.toVal = {
            label: localizedStopName(s.stop_name, s.stop_name_kn),
            ref: s.stop_id,
            stopObj: asStop,
          };
          this.render();
          void this.runPlan();
        }
      });
    });

    this.el.querySelectorAll<HTMLElement>(".recent-trip-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rec = recents[Number(btn.dataset.ridx ?? 0)];
        if (rec) {
          this.fromVal = { label: rec.fromLabel, ref: rec.fromRef, stopObj: null };
          this.toVal = { label: rec.toLabel, ref: rec.toRef, stopObj: null };
          this.render();
          void this.runPlan();
        }
      });
    });

    this.el.querySelectorAll<HTMLElement>("[data-plan-sort]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const s = btn.dataset.planSort;
        if (s === "fastest" || s === "fewest_transfers" || s === "least_walk") {
          this.sortBy = s;
          this.render();
          if (this.fromVal.ref && this.toVal.ref) void this.runPlan();
        }
      });
    });

    this.el.querySelectorAll<HTMLElement>("[data-plan-ac]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ac = btn.dataset.planAc;
        if (ac === "all" || ac === "ac" || ac === "non_ac") {
          this.acFilter = ac;
          this.render();
          if (this.fromVal.ref && this.toVal.ref) void this.runPlan();
        }
      });
    });

    this.el.querySelector("#plan-walk-btn")?.addEventListener("click", () => {
      this.maxWalkM = this.maxWalkM === 600 ? 900 : this.maxWalkM === 900 ? 400 : 600;
      this.render();
      if (this.fromVal.ref && this.toVal.ref) void this.runPlan();
    });

    this.el.querySelector("#plan-avoid-ord-btn")?.addEventListener("click", () => {
      this.avoidOrdinary = !this.avoidOrdinary;
      this.render();
      if (this.fromVal.ref && this.toVal.ref) void this.runPlan();
    });

    this.el.querySelector("#plan-more-opt-btn")?.addEventListener("click", () => {
      this.maxTransfers = this.maxTransfers === 1 ? 2 : 1;
      this.render();
      if (this.fromVal.ref && this.toVal.ref) void this.runPlan();
    });

    this.el.querySelector("#plan-go-btn")?.addEventListener("click", () => {
      void this.runPlan();
    });

    if (this.lastDirect) {
      this.renderDirect(this.lastDirect);
    }
    if (this.lastResult) {
      this.renderResults(this.lastResult);
    }
  }

  private bindStopAutocomplete(
    inputId: string,
    sugId: string,
    which: "from" | "to"
  ): void {
    const inp = this.el.querySelector<HTMLInputElement>(`#${inputId}`);
    const sugEl = this.el.querySelector<HTMLElement>(`#${sugId}`);
    if (!inp || !sugEl) return;

    let timer: number | null = null;
    let ac: AbortController | null = null;

    inp.addEventListener("input", () => {
      const q = inp.value.trim();
      if (which === "from") this.fromVal = { label: inp.value, ref: "", stopObj: null };
      else this.toVal = { label: inp.value, ref: "", stopObj: null };

      if (timer !== null) window.clearTimeout(timer);
      if (q.length < 2) {
        sugEl.classList.add("hidden");
        sugEl.innerHTML = "";
        return;
      }
      timer = window.setTimeout(async () => {
        if (ac) ac.abort();
        ac = new AbortController();
        try {
          const res = await searchStopsAndRoutes(q, ac.signal);
          if (ac.signal.aborted) return;
          this.showStopSuggestions(sugEl, inp, res.stops, which);
        } catch {
          // Ignore aborted/transient search errors
        }
      }, 200);
    });
  }

  private showStopSuggestions(
    sugEl: HTMLElement,
    inp: HTMLInputElement,
    stops: StopSearchItem[],
    which: "from" | "to"
  ): void {
    sugEl.innerHTML = "";
    if (stops.length === 0) {
      sugEl.classList.add("hidden");
      return;
    }
    for (const s of stops.slice(0, 6)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "inline-sug-item";
      const name = localizedStopName(s.stop_name, s.stop_name_kn);
      btn.textContent = s.stop_code ? `${name} (${s.stop_code})` : name;
      btn.addEventListener("click", () => {
        const chosen: EndpointState = { label: name, ref: s.stop_id, stopObj: s };
        if (which === "from") this.fromVal = chosen;
        else this.toVal = chosen;
        inp.value = name;
        sugEl.classList.add("hidden");
        if (this.fromVal.ref && this.toVal.ref) {
          void this.runPlan();
        }
      });
      sugEl.appendChild(btn);
    }
    sugEl.classList.remove("hidden");
  }

  private async runPlan(): Promise<void> {
    const resultsEl = this.el.querySelector("#plan-results");
    const directEl = this.el.querySelector("#plan-direct");
    if (!this.fromVal.ref || !this.toVal.ref) {
      if (directEl) directEl.innerHTML = "";
      if (resultsEl) {
        resultsEl.innerHTML = cartoonEmptyHtml(
          "Select both origin and destination stops (or My location / Pick on map)."
        );
      }
      return;
    }

    pushRecentTrip({
      fromLabel: this.fromVal.label,
      fromRef: this.fromVal.ref,
      toLabel: this.toVal.label,
      toRef: this.toVal.ref,
    });

    if (this.abortCtrl) this.abortCtrl.abort();
    const ctrl = new AbortController();
    this.abortCtrl = ctrl;

    if (resultsEl) {
      resultsEl.innerHTML = drivingBusLoaderHtml(t("loading"));
    }

    try {
      const when = this.leaveNow ? undefined : this.customTime;
      const opts: PlanQueryOptions = {
        sort: this.sortBy,
        acOnly: this.acFilter === "ac",
        nonAcOnly: this.acFilter === "non_ac",
        avoidTypes: this.avoidOrdinary ? ["ordinary", "old_non_lowfloor"] : undefined,
        maxWalkM: this.maxWalkM,
        maxTransfers: this.maxTransfers,
      };
      const [res, directRes] = await Promise.all([
        fetchPlan(
          this.fromVal.ref,
          this.toVal.ref,
          when,
          !this.leaveNow && this.arriveBy,
          ctrl.signal,
          opts
        ),
        fetchDirectRoutes(this.fromVal.ref, this.toVal.ref, when, ctrl.signal).catch(
          () => null
        ),
      ]);
      if (ctrl.signal.aborted) return;
      this.expandedStepsIdx = null;
      this.lastDirect = directRes;
      if (directRes) this.renderDirect(directRes);
      this.baselineFirstEtaSec = res.options[0]?.legs[0]?.live_eta?.eta_seconds ?? null;
      const evalInit = evaluatePlanDelayAndRerank(
        res.options,
        this.baselineFirstEtaSec,
        this.baselineFirstEtaSec,
        300,
      );
      this.delayAlertMsg = evalInit.betterOptionBanner;
      this.lastResult = { ...res, options: evalInit.options };
      this.renderResults(this.lastResult);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      if (resultsEl) {
        resultsEl.innerHTML = cartoonErrorHtml(
          err instanceof Error ? err.message : "Journey planning failed"
        );
      }
    }
  }

  private renderDirect(direct: DirectRoutesResponse): void {
    const directEl = this.el.querySelector("#plan-direct");
    if (!directEl) return;
    if (!direct.routes || direct.routes.length === 0) {
      directEl.innerHTML = "";
      return;
    }
    const items = direct.routes
      .slice(0, 5)
      .map((dr) => {
        const depsHtml = (dr.next_departures || [])
          .slice(0, 3)
          .map(
            (chip) =>
              `<span class="next-dep-chip">${chip.offset_min >= 0 ? `+${chip.offset_min}m` : chip.depart_time} <small>${escapeHtml(chip.eta_label)}</small></span>`
          )
          .join("");
        const liveHtml = dr.live_eta
          ? etaBadgeHtml(dr.live_eta.eta_seconds, dr.live_eta.eta_label)
          : "";
        return `
          <div class="direct-bus-card">
            <div class="direct-bus-head">
              <span class="route-badge">${escapeHtml(dr.route_no)}</span>
              ${busTypeBadgeHtml(dr.bus_type)}
              <span class="leg-stops">${dr.num_stops} stops · ~${dr.duration_min} min</span>
              ${liveHtml}
            </div>
            ${depsHtml ? `<div class="next-deps-row"><span>${escapeHtml(t("plan_next_deps"))}:</span>${depsHtml}</div>` : ""}
          </div>
        `;
      })
      .join("");
    directEl.innerHTML = `
      <div class="sub-section-title">${escapeHtml(t("plan_direct_heading"))} (${direct.count})</div>
      <div class="direct-buses-strip">${items}</div>
    `;
  }

  private renderResults(res: PlanResponse): void {
    const resultsEl = this.el.querySelector("#plan-results");
    if (!resultsEl) return;

    if (res.options.length === 0) {
      resultsEl.innerHTML = cartoonEmptyHtml(res.note || t("plan_empty"));
      return;
    }

    const noteHtml = res.note
      ? `<div class="banner banner-warn">${escapeHtml(res.note)}</div>`
      : "";
    const delayBannerHtml = this.delayAlertMsg
      ? `<div class="banner banner-warn">
          <span>${escapeHtml(this.delayAlertMsg)}</span>
          <button type="button" class="act-pill act-pill-primary" id="plan-replan-here-btn">Replan from here</button>
        </div>`
      : `<div class="plan-replan-bar">
          <button type="button" class="chip-btn" id="plan-replan-here-btn">Replan from here</button>
        </div>`;

    const cardsHtml = res.options
      .map((opt, idx) => {
        const badge =
          opt.transfers === 0
            ? t("plan_direct")
            : t("plan_transfer", { n: opt.transfers });
        const legsHtml = opt.legs
          .map((leg) => {
            const depsHtml = (leg.next_departures || [])
              .slice(0, 3)
              .map(
                (ch) =>
                  `<span class="next-dep-chip">${ch.offset_min >= 0 ? `+${ch.offset_min}m` : ch.depart_time} <small>${escapeHtml(ch.eta_label)}</small></span>`
              )
              .join("");
            const countdown = leg.live_eta
              ? `<span class="eta-countdown">${cartoonIcon("ic-clock", 12)} ${escapeHtml(formatEtaText(leg.live_eta.eta_seconds))}</span>`
              : "";
            const relHintHtml = leg.reliability_hint
              ? `<div class="leg-rel-hint">${escapeHtml(leg.reliability_hint)}</div>`
              : "";
            return `
          <div class="plan-leg">
            <div class="plan-leg-top">
              <span class="route-badge">${escapeHtml(leg.route_no)}</span>
              ${busTypeBadgeHtml(leg.bus_type)}
              <span class="leg-stops">${escapeHtml(t("plan_stops_count", { n: leg.num_stops }))}</span>
              ${leg.live_eta ? etaBadgeHtml(leg.live_eta.eta_seconds, leg.live_eta.eta_label) : ""}
              ${countdown}
            </div>
            <div class="plan-leg-path">
              ${escapeHtml(localizedStopName(leg.board_stop.stop_name, leg.board_stop.stop_name_kn))} (${escapeHtml(leg.depart_time)})
              &rarr;
              ${escapeHtml(localizedStopName(leg.alight_stop.stop_name, leg.alight_stop.stop_name_kn))} (${escapeHtml(leg.arrive_time)})
            </div>
            ${relHintHtml}
            ${depsHtml ? `<div class="next-deps-row"><span>${escapeHtml(t("plan_next_deps"))} (next 3):</span>${depsHtml}</div>` : ""}
          </div>`;
          })
          .join("");

        const backupsList = opt.backups ?? [];
        const backupsHtml =
          backupsList.length > 0
            ? `<details class="miss-backup-box" ${idx === 0 ? "open" : ""}>
                <summary>If you miss it (${backupsList.length} backup${backupsList.length > 1 ? "s" : ""})</summary>
                <div class="miss-backup-list">
                  ${backupsList
                    .map(
                      (bk) => `
                    <div class="miss-backup-row">
                      <span class="route-badge">${escapeHtml(bk.route_no)}</span>
                      <span class="miss-bk-text">${escapeHtml(bk.summary)} · <strong>${escapeHtml(bk.depart_time)}</strong>${bk.extra_walk_m > 0 ? ` (+${bk.extra_walk_m}m walk)` : ""}</span>
                      <span class="eta-pill ${bk.eta_label === "LIVE" ? "eta-live" : "eta-sched"}">${escapeHtml(bk.eta_label)}</span>
                    </div>`
                    )
                    .join("")}
                </div>
              </details>`
            : "";

        const isStepsOpen = this.expandedStepsIdx === idx;
        const stepsRows: string[] = [];
        if (isStepsOpen && opt.legs.length > 0) {
          if (opt.origin_walk_m > 25) {
            const b = opt.legs[0].board_stop;
            stepsRows.push(
              `<button type="button" class="step-item" data-step-lat="${b.lat}" data-step-lon="${b.lon}" data-step-lbl="${escapeHtml(b.stop_name)}">${cartoonIcon("ic-walk", 14)} Walk ${opt.origin_walk_m} m to ${escapeHtml(localizedStopName(b.stop_name, b.stop_name_kn))}</button>`
            );
          }
          opt.legs.forEach((leg, lIdx) => {
            stepsRows.push(
              `<button type="button" class="step-item" data-step-lat="${leg.board_stop.lat}" data-step-lon="${leg.board_stop.lon}" data-step-lbl="${escapeHtml(leg.route_no)}" data-step-opt="${idx}" data-step-leg="${lIdx}">${cartoonIcon("ic-bus-side", 14)} Board ${escapeHtml(leg.route_no)} at ${escapeHtml(localizedStopName(leg.board_stop.stop_name, leg.board_stop.stop_name_kn))} (${escapeHtml(leg.depart_time)}, ${leg.num_stops} stops) [${escapeHtml(leg.eta_label || "SCHEDULED")}]</button>`
            );
            stepsRows.push(
              `<button type="button" class="step-item" data-step-lat="${leg.alight_stop.lat}" data-step-lon="${leg.alight_stop.lon}" data-step-lbl="${escapeHtml(leg.alight_stop.stop_name)}">${cartoonIcon("ic-to-pin", 14)} Alight at ${escapeHtml(localizedStopName(leg.alight_stop.stop_name, leg.alight_stop.stop_name_kn))} (${escapeHtml(leg.arrive_time)})</button>`
            );
            if (lIdx < opt.legs.length - 1) {
              const nxt = opt.legs[lIdx + 1].board_stop;
              stepsRows.push(
                `<button type="button" class="step-item" data-step-lat="${nxt.lat}" data-step-lon="${nxt.lon}" data-step-lbl="${escapeHtml(nxt.stop_name)}">${cartoonIcon("ic-transfer", 14)} Transfer to ${escapeHtml(opt.legs[lIdx + 1].route_no)}</button>`
              );
            }
          });
          if (opt.dest_walk_m > 25) {
            const last = opt.legs[opt.legs.length - 1].alight_stop;
            stepsRows.push(
              `<button type="button" class="step-item" data-step-lat="${last.lat}" data-step-lon="${last.lon}" data-step-lbl="Destination">${cartoonIcon("ic-walk", 14)} Walk ${opt.dest_walk_m} m to destination</button>`
            );
          }
        }
        const stepsHtml = isStepsOpen
          ? `<div class="step-timeline-box">${stepsRows.join("")}</div>`
          : "";

        return `
        <div class="plan-option-card" data-opt-idx="${idx}" role="button" tabindex="0">
          <div class="plan-opt-head">
            <div>
              <strong>${escapeHtml(opt.depart_time)} &rarr; ${escapeHtml(opt.arrive_time)}</strong>
              <span class="plan-dur">(${opt.duration_min} min)</span>
            </div>
            <div class="plan-fare">
              <strong>&#8377;${opt.fare.price}</strong>
              <small>${escapeHtml(opt.fare.approximate ? t("plan_approx_fare") : t("plan_official_fare"))}</small>
            </div>
          </div>
          <div class="plan-opt-meta">
            <span class="tag-chip">${escapeHtml(badge)}</span>
            <span>${cartoonIcon("ic-walk", 13)} ${escapeHtml(t("plan_walk", { m: opt.walk_m }))}</span>
          </div>
          <div class="plan-legs">${legsHtml}</div>
          ${backupsHtml}
          ${stepsHtml}
          <div class="stop-actions-row">
            <button type="button" class="act-pill act-pill-primary" data-opt-preview="${idx}">Map</button>
            <button type="button" class="act-pill" data-opt-steps="${idx}">${escapeHtml(t("plan_step_by_step"))}</button>
            <button type="button" class="act-pill" data-opt-fare="${idx}">${escapeHtml(t("act_fare"))}</button>
            <button type="button" class="act-pill" data-opt-share="${idx}">${cartoonIcon("ic-share", 13)} ${escapeHtml(t("plan_share"))}</button>
          </div>
        </div>`;
      })
      .join("");

    resultsEl.innerHTML = `${noteHtml}${delayBannerHtml}<div class="plan-options-list">${cardsHtml}</div>`;

    resultsEl.querySelector("#plan-replan-here-btn")?.addEventListener("click", () => {
      const gps = getLastUserCoords();
      const firstBoard = res.options[0]?.legs[0]?.board_stop;
      if (gps) {
        this.fromVal = {
          label: t("plan_my_loc"),
          ref: `${gps.lat.toFixed(5)},${gps.lon.toFixed(5)}`,
          stopObj: null,
        };
      } else if (firstBoard) {
        this.fromVal = {
          label: localizedStopName(firstBoard.stop_name, firstBoard.stop_name_kn),
          ref: firstBoard.stop_id,
          stopObj: firstBoard,
        };
      }
      this.baselineFirstEtaSec = null;
      this.delayAlertMsg = null;
      this.render();
      void this.runPlan();
    });

    const openOption = (idx: number) => {
      const opt = res.options[idx];
      if (opt) {
        this.hide();
        this.callbacks.onShowOptionOnMap(opt);
      }
    };

    resultsEl.querySelectorAll<HTMLElement>("[data-opt-idx]").forEach((card) => {
      card.addEventListener("click", () => {
        openOption(Number(card.dataset.optIdx ?? 0));
      });
    });

    resultsEl.querySelectorAll<HTMLElement>("[data-opt-preview]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openOption(Number(btn.dataset.optPreview ?? 0));
      });
    });

    resultsEl.querySelectorAll<HTMLElement>("[data-opt-steps]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.optSteps ?? 0);
        this.expandedStepsIdx = this.expandedStepsIdx === idx ? null : idx;
        this.renderResults(res);
      });
    });

    resultsEl.querySelectorAll<HTMLElement>("[data-step-lat]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const optI = btn.dataset.stepOpt;
        const legI = btn.dataset.stepLeg;
        if (optI !== undefined && legI !== undefined) {
          const opt = res.options[Number(optI)];
          if (opt) {
            this.callbacks.onShowOptionOnMap(opt, Number(legI));
          }
        }
        const lat = Number(btn.dataset.stepLat ?? 0);
        const lon = Number(btn.dataset.stepLon ?? 0);
        const lbl = btn.dataset.stepLbl ?? "";
        if (Number.isFinite(lat) && Number.isFinite(lon)) {
          this.callbacks.onPreviewStep?.(lat, lon, lbl);
        }
      });
    });

    resultsEl.querySelectorAll<HTMLElement>("[data-opt-fare]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const opt = res.options[Number(btn.dataset.optFare ?? 0)];
        if (opt && opt.legs.length > 0) {
          const firstBoard = opt.legs[0].board_stop;
          const lastAlight = opt.legs[opt.legs.length - 1].alight_stop;
          this.hide();
          this.callbacks.onOpenFare(firstBoard, lastAlight);
        }
      });
    });

    resultsEl.querySelectorAll<HTMLElement>("[data-opt-share]").forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const opt = res.options[Number(btn.dataset.optShare ?? 0)];
        if (!opt) return;
        const link = this.buildDeepLinkUrl();
        const summary = opt.legs
          .map(
            (l) =>
              `${l.route_no}: ${l.board_stop.stop_name} (${l.depart_time}) -> ${l.alight_stop.stop_name} (${l.arrive_time})`
          )
          .join(" | ");
        const text = `BMTC Trip (${opt.depart_time}-${opt.arrive_time}, ₹${opt.fare.price}): ${summary}\n${link}`;
        if (navigator.share) {
          try {
            await navigator.share({ title: "BMTC Trip Plan", text, url: link });
            return;
          } catch {
            // Fall through to clipboard
          }
        }
        try {
          await navigator.clipboard.writeText(text);
          btn.textContent = "Copied";
        } catch {
          // Ignore
        }
      });
    });
  }
}
