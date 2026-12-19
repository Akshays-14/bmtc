import {
  fetchHealthStatus,
  fetchHelplines,
  fetchRouteDetail,
  fetchRoutesList,
  fetchStats,
  fetchTimetable,
  fetchVersionInfo,
  getLiveChainTier,
  searchStopsAndRoutes,
} from "../api/client";
import { getLang, localizedStopName, setLang, t } from "../i18n";
import { getLastUserCoords } from "../map/userLocation";
import {
  getClassicMode,
  getDarkTextWeight,
  getEnable3dBuses,
  getHomePlace,
  getReduceMotion,
  getTheme,
  getWorkPlace,
  setClassicMode,
  setDarkTextWeight,
  setEnable3dBuses,
  setHomePlace,
  setReduceMotion,
  setTheme,
  setWorkPlace,
} from "../state/storage";
import type {
  HelplinesResponse,
  RouteSearchItem,
  StopSearchItem,
} from "../types/api";
import { busTypeBadgeHtml, drivingBusLoaderHtml, escapeHtml } from "./helpers";

export type MoreSubTab = "routes" | "timetable" | "places" | "sos" | "stats" | "about";

export interface MoreSheetCallbacks {
  onLangChanged: () => void;
  onSelectRoute: (routeId: string) => void;
  onPlacesChanged: () => void;
  onReduceMotionChanged?: (enabled: boolean) => void;
  onEnable3dChanged?: (enabled: boolean) => void;
  onThemeChanged?: (theme: "light" | "dark") => void;
  onDarkWeightChanged?: (weight: "light" | "regular") => void;
  onClassicModeChanged?: (classic: boolean) => void;
  is3dFeatureEnabled?: () => boolean;
}

export class MoreSheetController {
  private el: HTMLElement;
  private activeTab: MoreSubTab = "routes";
  private helplinesCache: HelplinesResponse | null = null;

  private routeFilter = "";
  private routeTypeFilter = "";
  private routeSort = "name";
  private ttRoute: RouteSearchItem | null = null;
  private ttDirection = 0;
  private ttStopId = "";
  private ttDate = new Date().toISOString().slice(0, 10);

  private callbacks: MoreSheetCallbacks;

  constructor(callbacks: MoreSheetCallbacks) {
    this.el = document.getElementById("more-sheet") as HTMLElement;
    this.callbacks = callbacks;
  }

  show(initialTab?: MoreSubTab): void {
    if (initialTab) this.activeTab = initialTab;
    this.el.classList.remove("hidden");
    this.render();
  }

  openTimetableForRoute(route: RouteSearchItem, stopId?: string): void {
    this.ttRoute = route;
    this.ttDirection = 0;
    this.ttStopId = stopId || "";
    this.show("timetable");
  }

  hide(): void {
    this.el.classList.add("hidden");
  }

  private render(): void {
    const lang = getLang();
    const tabs: Array<{ id: MoreSubTab; label: string }> = [
      { id: "routes", label: t("tab_routes") },
      { id: "timetable", label: t("tab_timetable") },
      { id: "places", label: t("tab_places") },
      { id: "sos", label: t("tab_sos") },
      { id: "stats", label: t("tab_stats") },
      { id: "about", label: t("tab_about") },
    ];

    this.el.innerHTML = `
      <div class="sheet-header">
        <div class="sheet-title-wrap"><h2>${escapeHtml(t("more_title"))}</h2></div>
        <div class="sheet-actions">
          <button type="button" class="chip-btn" id="more-lang-btn">
            ${escapeHtml(t("more_language"))}: <strong>${lang === "en" ? "English" : "ಕನ್ನಡ"}</strong>
          </button>
          <button type="button" class="icon-btn" id="more-close-btn">&#10005;</button>
        </div>
      </div>
      <div class="sheet-body sheet-scroll">
        <div class="seg-row seg-wrap">
          ${tabs
            .map(
              (tb) =>
                `<button type="button" class="seg-btn ${this.activeTab === tb.id ? "is-active" : ""}" data-more-tab="${tb.id}">${escapeHtml(tb.label)}</button>`
            )
            .join("")}
        </div>
        <div id="more-content"></div>
      </div>
    `;

    this.el.querySelector("#more-close-btn")?.addEventListener("click", () => this.hide());
    this.el.querySelector("#more-lang-btn")?.addEventListener("click", () => {
      setLang(getLang() === "en" ? "kn" : "en");
      this.callbacks.onLangChanged();
      this.render();
    });
    this.el.querySelectorAll<HTMLElement>("[data-more-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.activeTab = btn.dataset.moreTab as MoreSubTab;
        this.render();
      });
    });

    const content = this.el.querySelector("#more-content") as HTMLElement;
    if (this.activeTab === "routes") void this.renderRoutesBrowser(content);
    else if (this.activeTab === "timetable") this.renderTimetable(content);
    else if (this.activeTab === "places") this.renderPlaces(content);
    else if (this.activeTab === "sos") void this.renderSos(content);
    else if (this.activeTab === "about") this.renderAbout(content);
    else void this.renderStats(content);
  }

  private async renderRoutesBrowser(container: HTMLElement): Promise<void> {
    container.innerHTML = `
      <div class="tool-card">
        <h3>${escapeHtml(t("route_browse_title"))}</h3>
        <input id="rb-filter-inp" class="text-input" type="search" value="${escapeHtml(this.routeFilter)}" placeholder="${escapeHtml(t("route_filter_ph"))}" />
        <div class="fare-opts-grid">
          <select id="rb-type-sel" class="select-input">
            <option value="">${escapeHtml(t("rb_filter_all_types"))}</option>
            <option value="ac" ${this.routeTypeFilter === "ac" ? "selected" : ""}>AC (All)</option>
            <option value="non_ac" ${this.routeTypeFilter === "non_ac" ? "selected" : ""}>Non-AC</option>
            <option value="ordinary" ${this.routeTypeFilter === "ordinary" ? "selected" : ""}>Ordinary</option>
            <option value="vajra" ${this.routeTypeFilter === "vajra" ? "selected" : ""}>Vajra (AC)</option>
            <option value="vayu_vajra" ${this.routeTypeFilter === "vayu_vajra" ? "selected" : ""}>Vayu Vajra (Airport)</option>
            <option value="ac_volvo" ${this.routeTypeFilter === "ac_volvo" ? "selected" : ""}>AC Volvo</option>
            <option value="electric" ${this.routeTypeFilter === "electric" ? "selected" : ""}>Electric</option>
            <option value="feeder" ${this.routeTypeFilter === "feeder" ? "selected" : ""}>Feeder</option>
          </select>
          <select id="rb-sort-sel" class="select-input">
            <option value="name" ${this.routeSort === "name" ? "selected" : ""}>${escapeHtml(t("rb_sort_name"))}</option>
            <option value="category" ${this.routeSort === "category" ? "selected" : ""}>${escapeHtml(t("rb_sort_category"))}</option>
          </select>
        </div>
        <div id="rb-list">${drivingBusLoaderHtml(t("loading"))}</div>
      </div>
    `;
    const inp = container.querySelector("#rb-filter-inp") as HTMLInputElement;
    const typeSel = container.querySelector("#rb-type-sel") as HTMLSelectElement;
    const sortSel = container.querySelector("#rb-sort-sel") as HTMLSelectElement;
    const listEl = container.querySelector("#rb-list") as HTMLElement;

    const loadList = async (q: string) => {
      try {
        const res = await fetchRoutesList(q, 0, 40, undefined, {
          busType: this.routeTypeFilter,
          sort: this.routeSort,
        });
        if (res.routes.length === 0) {
          listEl.innerHTML = `<div class="placeholder-box">${escapeHtml(t("search_empty"))}</div>`;
          return;
        }
        const useKn = getLang() === "kn";
        listEl.innerHTML = `
          <div class="sheet-meta">${res.total.toLocaleString()} routes</div>
          <div class="arrivals-list">
            ${res.routes
              .map(
                (r) => `
              <button type="button" class="arrival-row" data-rb-rid="${escapeHtml(r.route_id)}">
                <div class="arrival-left">
                  <span class="route-badge">${escapeHtml(r.route_short_name)}</span>
                  <div class="arrival-text">
                    <span class="arrival-dest">${escapeHtml((useKn && r.route_long_name_kn ? r.route_long_name_kn : r.route_long_name) || r.route_short_name)}</span>
                    ${r.route_desc ? `<span class="arrival-sub">${escapeHtml(r.route_desc)}</span>` : ""}
                  </div>
                </div>
                <div class="arrival-right">${busTypeBadgeHtml(r.service_category)}</div>
              </button>`
              )
              .join("")}
          </div>
        `;
        listEl.querySelectorAll<HTMLElement>("[data-rb-rid]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const rid = btn.dataset.rbRid;
            if (rid) {
              this.hide();
              this.callbacks.onSelectRoute(rid);
            }
          });
        });
      } catch (err) {
        listEl.innerHTML = `<div class="placeholder-box">${escapeHtml(
          err instanceof Error ? err.message : "Failed to load routes"
        )}</div>`;
      }
    };

    let timer: number | null = null;
    inp.addEventListener("input", () => {
      this.routeFilter = inp.value;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => void loadList(this.routeFilter), 200);
    });
    typeSel.addEventListener("change", () => {
      this.routeTypeFilter = typeSel.value;
      void loadList(this.routeFilter);
    });
    sortSel.addEventListener("change", () => {
      this.routeSort = sortSel.value;
      void loadList(this.routeFilter);
    });
    await loadList(this.routeFilter);
  }

  private renderPlaces(container: HTMLElement): void {
    const home = getHomePlace();
    const work = getWorkPlace();

    container.innerHTML = `
      <div class="tool-card">
        <h3>${escapeHtml(t("places_title"))}</h3>
        <div class="plan-field-wrap">
          <label class="field-lbl">${escapeHtml(t("place_home"))}: <strong>${escapeHtml(home ? localizedStopName(home.stop_name, home.stop_name_kn) : "Not set")}</strong></label>
          <input id="place-home-inp" class="text-input" type="search" placeholder="${escapeHtml(t("set_home"))}" />
          <div id="place-home-sug" class="inline-sugs hidden"></div>
        </div>
        <div class="plan-field-wrap">
          <label class="field-lbl">${escapeHtml(t("place_work"))}: <strong>${escapeHtml(work ? localizedStopName(work.stop_name, work.stop_name_kn) : "Not set")}</strong></label>
          <input id="place-work-inp" class="text-input" type="search" placeholder="${escapeHtml(t("set_work"))}" />
          <div id="place-work-sug" class="inline-sugs hidden"></div>
        </div>
        <div class="seg-row">
          ${home ? `<button type="button" class="chip-btn" id="clear-home-btn">Clear ${escapeHtml(t("place_home"))}</button>` : ""}
          ${work ? `<button type="button" class="chip-btn" id="clear-work-btn">Clear ${escapeHtml(t("place_work"))}</button>` : ""}
        </div>
      </div>
    `;

    const bindPicker = (inpId: string, sugId: string, onPick: (s: StopSearchItem) => void) => {
      const inp = container.querySelector<HTMLInputElement>(`#${inpId}`);
      const sugEl = container.querySelector<HTMLElement>(`#${sugId}`);
      if (!inp || !sugEl) return;
      let timer: number | null = null;
      inp.addEventListener("input", () => {
        const q = inp.value.trim();
        if (timer !== null) window.clearTimeout(timer);
        if (q.length < 2) {
          sugEl.classList.add("hidden");
          return;
        }
        timer = window.setTimeout(async () => {
          try {
            const res = await searchStopsAndRoutes(q);
            sugEl.innerHTML = "";
            for (const s of res.stops.slice(0, 6)) {
              const b = document.createElement("button");
              b.type = "button";
              b.className = "inline-sug-item";
              b.textContent = localizedStopName(s.stop_name, s.stop_name_kn);
              b.addEventListener("click", () => {
                onPick(s);
                this.callbacks.onPlacesChanged();
                this.render();
              });
              sugEl.appendChild(b);
            }
            sugEl.classList.toggle("hidden", res.stops.length === 0);
          } catch {
            // Ignore
          }
        }, 200);
      });
    };

    bindPicker("place-home-inp", "place-home-sug", (s) =>
      setHomePlace({
        stop_id: s.stop_id,
        stop_name: s.stop_name,
        stop_name_kn: s.stop_name_kn,
        lat: s.lat,
        lon: s.lon,
      })
    );
    bindPicker("place-work-inp", "place-work-sug", (s) =>
      setWorkPlace({
        stop_id: s.stop_id,
        stop_name: s.stop_name,
        stop_name_kn: s.stop_name_kn,
        lat: s.lat,
        lon: s.lon,
      })
    );

    container.querySelector("#clear-home-btn")?.addEventListener("click", () => {
      setHomePlace(null);
      this.callbacks.onPlacesChanged();
      this.render();
    });
    container.querySelector("#clear-work-btn")?.addEventListener("click", () => {
      setWorkPlace(null);
      this.callbacks.onPlacesChanged();
      this.render();
    });
  }

  private renderTimetable(container: HTMLElement): void {
    container.innerHTML = `
      <div class="tool-card">
        <h3>${escapeHtml(t("tt_title"))}</h3>
        <div class="plan-field-wrap">
          <input id="tt-route-inp" class="text-input" type="search" value="${escapeHtml(this.ttRoute ? this.ttRoute.route_short_name : "")}" placeholder="Route (e.g. 500-CA, KIA-8C)" />
          <div id="tt-route-sug" class="inline-sugs hidden"></div>
        </div>
        <div class="seg-row">
          <button type="button" class="seg-btn ${this.ttDirection === 0 ? "is-active" : ""}" id="tt-dir-0">${escapeHtml(t("route_up"))}</button>
          <button type="button" class="seg-btn ${this.ttDirection === 1 ? "is-active" : ""}" id="tt-dir-1">${escapeHtml(t("route_down"))}</button>
          <input id="tt-date-inp" type="date" class="time-input" value="${escapeHtml(this.ttDate)}" />
        </div>
        <div id="tt-stop-wrap"></div>
        <button type="button" class="primary-btn full-btn" id="tt-go-btn">${escapeHtml(t("tt_load"))}</button>
        <div id="tt-out"></div>
      </div>
    `;

    const rInp = container.querySelector("#tt-route-inp") as HTMLInputElement;
    const rSug = container.querySelector("#tt-route-sug") as HTMLElement;
    let timer: number | null = null;
    rInp.addEventListener("input", () => {
      const q = rInp.value.trim();
      if (timer !== null) window.clearTimeout(timer);
      if (!q) {
        rSug.classList.add("hidden");
        return;
      }
      timer = window.setTimeout(async () => {
        try {
          const res = await searchStopsAndRoutes(q);
          rSug.innerHTML = "";
          for (const rt of res.routes.slice(0, 6)) {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "inline-sug-item";
            b.textContent = `${rt.route_short_name} — ${rt.route_long_name}`;
            b.addEventListener("click", async () => {
              this.ttRoute = rt;
              this.ttStopId = "";
              rInp.value = rt.route_short_name;
              rSug.classList.add("hidden");
              await loadRouteStopsAndTimetable();
            });
            rSug.appendChild(b);
          }
          rSug.classList.toggle("hidden", res.routes.length === 0);
        } catch {
          // Ignore
        }
      }, 200);
    });

    container.querySelector("#tt-dir-0")?.addEventListener("click", () => {
      this.ttDirection = 0;
      this.ttStopId = "";
      this.render();
    });
    container.querySelector("#tt-dir-1")?.addEventListener("click", () => {
      this.ttDirection = 1;
      this.ttStopId = "";
      this.render();
    });
    container
      .querySelector<HTMLInputElement>("#tt-date-inp")
      ?.addEventListener("change", (e) => {
        this.ttDate = (e.target as HTMLInputElement).value;
      });

    const loadRouteStopsAndTimetable = async () => {
      const out = container.querySelector("#tt-out") as HTMLElement;
      const stopWrap = container.querySelector("#tt-stop-wrap") as HTMLElement;
      if (!this.ttRoute) {
        out.innerHTML = `<div class="placeholder-box">Search and pick a route first.</div>`;
        return;
      }
      out.innerHTML = `<div class="placeholder-box">${escapeHtml(t("loading"))}</div>`;
      try {
        const det = await fetchRouteDetail(this.ttRoute.route_id, this.ttDate);
        const dir =
          det.directions?.find((d) => d.direction_id === this.ttDirection) ??
          det.directions?.[0];
        const stops = dir?.stops ?? det.stops;
        if (stops.length > 0) {
          if (!this.ttStopId || !stops.some((s) => s.stop_id === this.ttStopId)) {
            this.ttStopId = stops[0].stop_id;
          }
          stopWrap.innerHTML = `
            <select id="tt-stop-sel" class="select-input">
              ${stops
                .map(
                  (s) =>
                    `<option value="${escapeHtml(s.stop_id)}" ${s.stop_id === this.ttStopId ? "selected" : ""}>${escapeHtml(localizedStopName(s.stop_name, s.stop_name_kn))}</option>`
                )
                .join("")}
            </select>
          `;
          stopWrap
            .querySelector<HTMLSelectElement>("#tt-stop-sel")
            ?.addEventListener("change", (e) => {
              this.ttStopId = (e.target as HTMLSelectElement).value;
              void loadRouteStopsAndTimetable();
            });
        }
        const tt = await fetchTimetable(
          this.ttRoute.route_id,
          this.ttDirection,
          this.ttStopId || undefined,
          this.ttDate
        );
        if (tt.departures.length === 0) {
          out.innerHTML = `<div class="placeholder-box">${escapeHtml(t("tt_empty"))}</div>`;
          return;
        }
        out.innerHTML = `
          <div class="sheet-meta">${escapeHtml(tt.day_type.toUpperCase())} &middot; ${tt.departures.length} departures</div>
          <div class="tt-grid">${tt.departures
            .map(
              (d) =>
                `<span class="tt-chip">${escapeHtml(d.time)}${d.next_day ? "<sup>+1d</sup>" : ""}</span>`
            )
            .join("")}</div>
        `;
      } catch (err) {
        out.innerHTML = `<div class="placeholder-box">${escapeHtml(
          err instanceof Error ? err.message : "Failed to load timetable"
        )}</div>`;
      }
    };

    container
      .querySelector("#tt-go-btn")
      ?.addEventListener("click", () => void loadRouteStopsAndTimetable());
    if (this.ttRoute) {
      void loadRouteStopsAndTimetable();
    }
  }

  private async ensureHelplines(): Promise<HelplinesResponse> {
    if (!this.helplinesCache) {
      this.helplinesCache = await fetchHelplines();
    }
    return this.helplinesCache;
  }

  private async renderSos(container: HTMLElement): Promise<void> {
    container.innerHTML = `<div class="placeholder-box">${escapeHtml(t("loading"))}</div>`;
    try {
      const meta = await this.ensureHelplines();
      const lang = getLang();
      const disclaimer = t(meta.disclaimer_key || "sos_disclaimer");

      const contactsHtml = meta.contacts
        .map(
          (c) => `
        <a class="sos-card" href="${escapeHtml(c.tel)}">
          <div>
            <strong>${escapeHtml(lang === "kn" ? c.label_kn : c.label_en)}</strong>
            <div class="sheet-meta">${escapeHtml(c.source)}</div>
          </div>
          <span class="sos-num">${escapeHtml(c.number)}</span>
        </a>`
        )
        .join("");

      const fb = meta.feedback_links;
      const feedbackHtml = fb
        ? `<div class="sub-section-title">${escapeHtml(t("feedback_title"))}</div>
           <div class="links-stack">
             <a class="chip-btn link-btn" href="${escapeHtml(fb.grievance_portal)}" target="_blank" rel="noopener noreferrer">BMTC Grievance Portal (crm.mybmtc.com)</a>
             <a class="chip-btn link-btn" href="${escapeHtml(fb.portal)}" target="_blank" rel="noopener noreferrer">BMTC Official Website (mybmtc.karnataka.gov.in)</a>
             <a class="chip-btn link-btn" href="${escapeHtml(fb.complaints_email)}">Email: complaints@mybmtc.com</a>
           </div>`
        : "";

      container.innerHTML = `
        <div class="tool-card">
          <h3>${escapeHtml(t("sos_title"))}</h3>
          <div class="banner banner-warn">${escapeHtml(disclaimer)}</div>
          <button type="button" class="primary-btn full-btn" id="sos-share-btn">${escapeHtml(t("sos_share_loc"))}</button>
          <div id="sos-share-msg" class="sheet-meta"></div>
          <div class="sos-list">${contactsHtml}</div>
          ${feedbackHtml}
        </div>
      `;

      container.querySelector("#sos-share-btn")?.addEventListener("click", async () => {
        const msgEl = container.querySelector("#sos-share-msg") as HTMLElement;
        const coords = getLastUserCoords();
        const text = coords
          ? `My Bengaluru location: https://maps.google.com/?q=${coords.lat.toFixed(5)},${coords.lon.toFixed(5)}`
          : "Sharing from BMTC Live Tracker (tap Locate me first for exact GPS coordinates).";
        if (navigator.share) {
          try {
            await navigator.share({ title: "My Live Location", text });
            msgEl.textContent = t("sos_shared_ok");
            return;
          } catch {
            // Fall back to clipboard
          }
        }
        try {
          await navigator.clipboard.writeText(text);
          msgEl.textContent = t("sos_copied");
        } catch {
          msgEl.textContent = text;
        }
      });
    } catch (err) {
      container.innerHTML = `<div class="placeholder-box">${escapeHtml(
        err instanceof Error ? err.message : "Failed to load helplines"
      )}</div>`;
    }
  }

  private async renderStats(container: HTMLElement): Promise<void> {
    container.innerHTML = `<div class="placeholder-box">${escapeHtml(t("loading"))}</div>`;
    try {
      const s = await fetchStats();
      const d = s.database;
      const l = s.live;
      const typesHtml = Object.entries(l.by_type)
        .map(([k, v]) => `<span class="tag-chip">${escapeHtml(k)}: <strong>${v}</strong></span>`)
        .join("");
      const modelsHtml = l.by_model
        ? Object.entries(l.by_model)
            .map(([k, v]) => `<span class="tag-chip">${escapeHtml(k)}: <strong>${v}</strong></span>`)
            .join("")
        : "";
      container.innerHTML = `
        <div class="tool-card">
          <h3>${escapeHtml(t("stats_title"))}</h3>
          <p class="sheet-meta">Generated: ${escapeHtml(s.generated_at)}</p>
          <div class="stats-grid">
            <div>Stops: <strong>${d.stops.toLocaleString()}</strong></div>
            <div>Routes: <strong>${d.routes.toLocaleString()}</strong> (${d.unique_route_numbers.toLocaleString()} unique)</div>
            <div>Trips: <strong>${d.trips.toLocaleString()}</strong></div>
            <div>Shapes: <strong>${d.shapes.toLocaleString()}</strong></div>
            <div>Stop-times: <strong>${d.stop_times.toLocaleString()}</strong></div>
            <div>Fare rules: <strong>${d.fare_rules.toLocaleString()}</strong> (${s.fare_validation.verified_samples_matched}/${s.fare_validation.verified_samples_total} matched)</div>
            <div>Kannada stops: <strong>${d.kannada_stops_pct}%</strong></div>
            <div>Kannada routes: <strong>${d.kannada_routes_pct}% GTFS</strong>${d.kannada_routes_derived_pct !== undefined ? ` / <strong>${d.kannada_routes_derived_pct}% derived</strong>` : ""}</div>
            <div>Live buses: <strong>${l.live_count}</strong> (age: ${l.live_age_seconds ?? "—"}s, stale: ${l.live_stale ? "yes" : "no"})</div>
            <div>Active source: <strong>${escapeHtml(l.live_source || "reclaim_primary")}</strong> (switches: ${l.source_switches ?? 0})</div>
            <div>Route match: <strong>${l.matched_route_pct}%</strong> | Info match: <strong>${l.matched_info_pct}%</strong> | Trip match: <strong>${l.matched_trip_pct}%</strong></div>
            ${
              s.history
                ? `<div>History DB: <strong>${s.history.size_mb} MB</strong> (${s.history.position_rows.toLocaleString()} pts, ~${s.history.mb_per_day_est} MB/day, ${s.history.retention_days}d retention)</div>`
                : ""
            }
          </div>
          ${
            s.eta_accuracy
              ? `<div class="sub-section-title">ETA Accuracy Log (${s.eta_accuracy.total_observations} samples: ${escapeHtml(s.eta_accuracy.status)})</div>
                 <div class="tags-row">${Object.entries(s.eta_accuracy.by_label)
                   .map(
                     ([lbl, st]) =>
                       `<span class="tag-chip">${escapeHtml(lbl)}: n=${st.count}${st.avg_abs_error_s !== null ? ` · avg ${st.avg_abs_error_s}s · med ${st.median_abs_error_s}s` : ""}</span>`
                   )
                   .join("")}</div>`
              : ""
          }
          <div class="sub-section-title">Live buses by type</div>
          <div class="tags-row">${typesHtml}</div>
          ${
            modelsHtml
              ? `<div class="sub-section-title">3D models (unknown fallback: ${l.unknown_model_share_pct ?? 0}%)</div>
                 <div class="tags-row">${modelsHtml}</div>`
              : ""
          }
          <div class="sub-section-title">Unverified items</div>
          <ul class="mini-ul">${s.unverified_items.map((x) => `<li>${escapeHtml(x)}</li>`).join("")}</ul>
          <div class="sub-section-title">Out of scope by design</div>
          <ul class="mini-ul">${s.out_of_scope_items.map((x) => `<li>${escapeHtml(x)}</li>`).join("")}</ul>
        </div>
      `;
    } catch (err) {
      container.innerHTML = `<div class="placeholder-box">${escapeHtml(
        err instanceof Error ? err.message : "Failed to load data coverage stats"
      )}</div>`;
    }
  }

  private renderAbout(container: HTMLElement): void {
    const rm = getReduceMotion();
    const use3d = getEnable3dBuses();
    const theme = getTheme();
    const darkWeight = getDarkTextWeight();
    const classic = getClassicMode();
    const feature3d = this.callbacks.is3dFeatureEnabled?.() ?? true;
    container.innerHTML = `
      <div class="tool-card">
        <h3>${escapeHtml(t("about_title"))}</h3>
        <div class="banner banner-warn">${escapeHtml(t("about_not_affiliated"))}</div>
        <div class="placeholder-box">${escapeHtml(t("about_privacy"))}</div>
        <div class="sub-section-title">Credits</div>
        <ul class="mini-ul">
          <li><strong>Live bus data and bus-route data:</strong> <a href="https://maps.reclaim.city/bmtc" target="_blank" rel="noopener noreferrer">Re:Claim (maps.reclaim.city/bmtc)</a></li>
          <li><strong>3D bus models:</strong> <a href="https://maps.reclaim.city/bmtc" target="_blank" rel="noopener noreferrer">Re:Claim (maps.reclaim.city/bmtc)</a></li>
          <li><strong>Design inspiration:</strong> Ideas and live-data processing from Re:Claim's BMTC map</li>
          <li><strong>GTFS source:</strong> BMTC static GTFS schedule data</li>
          <li><strong>Map data &amp; tiles:</strong> OpenStreetMap contributors (ODbL) · OpenFreeMap / OpenMapTiles</li>
          <li><strong>Libraries &amp; fonts:</strong> MapLibre GL JS (BSD-3-Clause), Three.js (MIT), Draco (Apache-2.0), FastAPI (MIT), Fredoka (SIL OFL 1.1), Noto Sans Kannada (SIL OFL 1.1)</li>
        </ul>
        <div class="seg-row seg-wrap">
          <button type="button" class="seg-btn ${theme === "dark" ? "is-active" : ""}" id="about-theme-btn" aria-pressed="${theme === "dark"}">
            ${escapeHtml(t("theme_label"))}: <strong>${escapeHtml(theme === "dark" ? t("theme_dark") : t("theme_light"))}</strong>
          </button>
          <button type="button" class="seg-btn ${darkWeight === "regular" ? "is-active" : ""}" id="about-dark-weight-btn" aria-pressed="${darkWeight === "regular"}">
            ${escapeHtml(t("dark_weight_label"))}: <strong>${escapeHtml(darkWeight === "regular" ? t("dark_weight_regular") : t("dark_weight_light"))}</strong>
          </button>
          <button type="button" class="seg-btn ${classic ? "is-active" : ""}" id="about-classic-btn" aria-pressed="${classic}">
            ${escapeHtml(t("classic_mode"))}: <strong>${classic ? "ON" : "OFF"}</strong>
          </button>
          ${
            feature3d
              ? `<button type="button" class="seg-btn ${use3d ? "is-active" : ""}" id="about-3d-buses-btn" aria-pressed="${use3d}">
                  ${escapeHtml(t("buses_3d_toggle"))}: <strong>${use3d ? "ON" : "OFF"}</strong>
                </button>`
              : ""
          }
          <button type="button" class="seg-btn ${rm ? "is-active" : ""}" id="about-reduce-motion-btn" aria-pressed="${rm}">
            ${escapeHtml(t("reduce_motion"))}: <strong>${rm ? "ON" : "OFF"}</strong>
          </button>
        </div>
        <div class="sub-section-title">Status</div>
        <div id="about-status-box" class="placeholder-box">${escapeHtml(t("loading"))}</div>
        <div class="sub-section-title">${escapeHtml(t("feedback_title"))}</div>
        <div class="links-stack">
          <a class="chip-btn link-btn" href="https://maps.reclaim.city/bmtc/" target="_blank" rel="noopener noreferrer">reclaim.city BMTC Feed &amp; Map</a>
          <a class="chip-btn link-btn" href="https://crm.mybmtc.com/" target="_blank" rel="noopener noreferrer">BMTC Grievance Portal</a>
          <a class="chip-btn link-btn" href="mailto:complaints@mybmtc.com">complaints@mybmtc.com</a>
        </div>
      </div>
    `;
    container.querySelector("#about-theme-btn")?.addEventListener("click", () => {
      const next = getTheme() === "dark" ? "light" : "dark";
      setTheme(next);
      this.callbacks.onThemeChanged?.(next);
      this.renderAbout(container);
    });
    container.querySelector("#about-dark-weight-btn")?.addEventListener("click", () => {
      const next = getDarkTextWeight() === "regular" ? "light" : "regular";
      setDarkTextWeight(next);
      this.callbacks.onDarkWeightChanged?.(next);
      this.renderAbout(container);
    });
    container.querySelector("#about-classic-btn")?.addEventListener("click", () => {
      const next = !getClassicMode();
      setClassicMode(next);
      this.callbacks.onClassicModeChanged?.(next);
      this.renderAbout(container);
    });
    container.querySelector("#about-3d-buses-btn")?.addEventListener("click", () => {
      const next = !getEnable3dBuses();
      setEnable3dBuses(next);
      this.callbacks.onEnable3dChanged?.(next);
      this.renderAbout(container);
    });
    container.querySelector("#about-reduce-motion-btn")?.addEventListener("click", () => {
      const next = !getReduceMotion();
      setReduceMotion(next);
      this.callbacks.onReduceMotionChanged?.(next);
      this.renderAbout(container);
    });
    const statusBox = container.querySelector("#about-status-box") as HTMLElement | null;
    if (statusBox) {
      void Promise.all([
        fetchVersionInfo().catch(() => null),
        fetchHealthStatus().catch(() => null),
      ]).then(([ver, health]) => {
        const tier = getLiveChainTier();
        const liveSrc = health?.live_source || tier;
        const scheduleStatus = ver?.db_available ? "Ready (static schedule bundle)" : "Temporarily unavailable";
        const healthTxt = health ? `OK (${health.live_count ?? 0} buses, age ${health.live_age_seconds ?? "—"}s)` : (navigator.onLine ? "Fallback / Degraded" : "Offline");
        statusBox.innerHTML = `
          <div>Active live source: <strong>${escapeHtml(String(liveSrc))}</strong> (client tier: ${escapeHtml(tier)})</div>
          <div>Schedule data: <strong>${escapeHtml(scheduleStatus)}</strong> · GTFS: <strong>${escapeHtml(ver?.gtfs_date || "—")}</strong></div>
          <div>Build hash: <strong>${escapeHtml(ver?.db_build_hash || ver?.build_hash || "—")}</strong> · API health: <strong>${escapeHtml(healthTxt)}</strong></div>
        `;
      });
    }
  }
}
