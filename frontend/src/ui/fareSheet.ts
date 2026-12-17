import {
  fetchFare,
  fetchFareChart,
  fetchNearbyStops,
  searchStopsAndRoutes,
} from "../api/client";
import { getLang, localizedStopName, t } from "../i18n";
import { getLastUserCoords } from "../map/userLocation";
import type {
  FareChartResponse,
  FareResponse,
  StopSearchItem,
} from "../types/api";
import { busTypeBadgeHtml, escapeHtml } from "./helpers";

export interface FareSheetCallbacks {
  onSelectRoute: (routeId: string) => void;
  onRequestLocation: (cb: (coords: { lat: number; lon: number }) => void) => void;
}

export class FareSheetController {
  private el: HTMLElement;
  private callbacks: FareSheetCallbacks;
  private subTab: "calc" | "chart" = "calc";
  private fromStop: StopSearchItem | null = null;
  private toStop: StopSearchItem | null = null;
  private service = "ordinary";
  private passengers = 1;
  private lastFare: FareResponse | null = null;
  private chartCache: FareChartResponse | null = null;

  constructor(callbacks: FareSheetCallbacks) {
    this.el = document.getElementById("fare-sheet") as HTMLElement;
    this.callbacks = callbacks;
  }

  show(subTab?: "calc" | "chart"): void {
    if (subTab) this.subTab = subTab;
    this.el.classList.remove("hidden");
    this.render();
    if (this.fromStop && this.toStop && this.subTab === "calc") {
      void this.calculate();
    }
  }

  showForStops(
    fromStop: StopSearchItem | null,
    toStop: StopSearchItem | null,
    service = "ordinary"
  ): void {
    if (fromStop) this.fromStop = fromStop;
    if (toStop) this.toStop = toStop;
    this.service = service;
    this.subTab = "calc";
    this.lastFare = null;
    this.el.classList.remove("hidden");
    this.render();
    if (this.fromStop && this.toStop) {
      void this.calculate();
    }
  }

  hide(): void {
    this.el.classList.add("hidden");
  }

  private render(): void {
    const fromText = this.fromStop
      ? localizedStopName(this.fromStop.stop_name, this.fromStop.stop_name_kn)
      : "";
    const toText = this.toStop
      ? localizedStopName(this.toStop.stop_name, this.toStop.stop_name_kn)
      : "";

    this.el.innerHTML = `
      <div class="sheet-header">
        <div class="sheet-title-wrap">
          <h2>${escapeHtml(t("fare_title"))}</h2>
          <p class="sheet-meta">${escapeHtml(t("fare_info_banner"))}</p>
        </div>
        <button type="button" class="icon-btn" id="fare-close-btn">&#10005;</button>
      </div>
      <div class="sheet-body sheet-scroll">
        <div class="seg-row">
          <button type="button" class="seg-btn ${this.subTab === "calc" ? "is-active" : ""}" id="fare-tab-calc">${escapeHtml(t("fare_calc_tab"))}</button>
          <button type="button" class="seg-btn ${this.subTab === "chart" ? "is-active" : ""}" id="fare-tab-chart">${escapeHtml(t("fare_chart_tab"))}</button>
        </div>
        <div id="fare-body"></div>
      </div>
    `;

    this.el
      .querySelector("#fare-close-btn")
      ?.addEventListener("click", () => this.hide());
    this.el.querySelector("#fare-tab-calc")?.addEventListener("click", () => {
      this.subTab = "calc";
      this.render();
    });
    this.el.querySelector("#fare-tab-chart")?.addEventListener("click", () => {
      this.subTab = "chart";
      this.render();
    });

    const body = this.el.querySelector("#fare-body") as HTMLElement;
    if (this.subTab === "chart") {
      void this.renderChart(body);
      return;
    }

    body.innerHTML = `
      <div class="tool-card">
        <div class="plan-field-wrap">
          <input id="fare-from-inp" class="text-input" type="search" value="${escapeHtml(fromText)}" placeholder="${escapeHtml(t("plan_from"))}" autocomplete="off" />
          <div class="field-actions">
            <button type="button" class="mini-btn" id="fare-from-gps">${escapeHtml(t("plan_my_loc"))}</button>
          </div>
          <div id="fare-from-sug" class="inline-sugs hidden"></div>
        </div>

        <div class="plan-swap-row">
          <button type="button" class="chip-btn" id="fare-swap-btn">&#8645; ${escapeHtml(t("plan_swap"))}</button>
        </div>

        <div class="plan-field-wrap">
          <input id="fare-to-inp" class="text-input" type="search" value="${escapeHtml(toText)}" placeholder="${escapeHtml(t("plan_to"))}" autocomplete="off" />
          <div id="fare-to-sug" class="inline-sugs hidden"></div>
        </div>

        <div class="fare-opts-grid">
          <div>
            <label class="field-lbl" for="fare-svc-sel">${escapeHtml(t("fare_service"))}</label>
            <select id="fare-svc-sel" class="select-input">
              <option value="ordinary" ${this.service === "ordinary" ? "selected" : ""}>${escapeHtml(t("fare_ordinary"))}</option>
              <option value="vajra" ${this.service === "vajra" ? "selected" : ""}>${escapeHtml(t("fare_vajra"))}</option>
              <option value="ac_volvo" ${this.service === "ac_volvo" ? "selected" : ""}>${escapeHtml(t("fare_ac_volvo"))}</option>
              <option value="vayu_vajra" ${this.service === "vayu_vajra" ? "selected" : ""}>${escapeHtml(t("fare_vayu"))}</option>
            </select>
          </div>
          <div>
            <label class="field-lbl" for="fare-pax-sel">${escapeHtml(t("fare_passengers"))}</label>
            <select id="fare-pax-sel" class="select-input">
              ${[1, 2, 3, 4, 5]
                .map(
                  (n) =>
                    `<option value="${n}" ${this.passengers === n ? "selected" : ""}>${n}</option>`
                )
                .join("")}
            </select>
          </div>
        </div>

        <button type="button" class="primary-btn full-btn" id="fare-go-btn">${escapeHtml(t("fare_calculate"))}</button>
        <div id="fare-out"></div>
        <p class="sheet-meta">${escapeHtml(t("fare_shakti_note"))}</p>
      </div>
    `;

    this.bindStopSearch(
      body.querySelector("#fare-from-inp") as HTMLInputElement,
      body.querySelector("#fare-from-sug") as HTMLElement,
      (s) => {
        this.fromStop = s;
        if (this.fromStop && this.toStop) void this.calculate();
      }
    );
    this.bindStopSearch(
      body.querySelector("#fare-to-inp") as HTMLInputElement,
      body.querySelector("#fare-to-sug") as HTMLElement,
      (s) => {
        this.toStop = s;
        if (this.fromStop && this.toStop) void this.calculate();
      }
    );

    body.querySelector("#fare-from-gps")?.addEventListener("click", () => {
      const assignNearest = async (coords: { lat: number; lon: number }) => {
        try {
          const near = await fetchNearbyStops(coords.lat, coords.lon);
          if (near.stops.length > 0) {
            this.fromStop = near.stops[0];
            this.render();
            if (this.toStop) void this.calculate();
          }
        } catch {
          // Ignore
        }
      };
      const gps = getLastUserCoords();
      if (gps) {
        void assignNearest(gps);
      } else {
        this.callbacks.onRequestLocation((coords) => {
          void assignNearest(coords);
        });
      }
    });

    body.querySelector("#fare-swap-btn")?.addEventListener("click", () => {
      const tmp = this.fromStop;
      this.fromStop = this.toStop;
      this.toStop = tmp;
      this.render();
      if (this.fromStop && this.toStop) void this.calculate();
    });

    body
      .querySelector<HTMLSelectElement>("#fare-svc-sel")
      ?.addEventListener("change", (e) => {
        this.service = (e.target as HTMLSelectElement).value;
        if (this.fromStop && this.toStop) void this.calculate();
      });

    body
      .querySelector<HTMLSelectElement>("#fare-pax-sel")
      ?.addEventListener("change", (e) => {
        this.passengers = Number((e.target as HTMLSelectElement).value) || 1;
        if (this.fromStop && this.toStop) void this.calculate();
      });

    body.querySelector("#fare-go-btn")?.addEventListener("click", () => {
      void this.calculate();
    });

    if (this.lastFare) {
      this.renderFareResult(this.lastFare);
    }
  }

  private bindStopSearch(
    inp: HTMLInputElement,
    sugEl: HTMLElement,
    onPick: (s: StopSearchItem) => void
  ): void {
    let timer: number | null = null;
    let ac: AbortController | null = null;
    inp.addEventListener("input", () => {
      const q = inp.value.trim();
      if (timer !== null) window.clearTimeout(timer);
      if (q.length < 2) {
        sugEl.classList.add("hidden");
        return;
      }
      timer = window.setTimeout(async () => {
        if (ac) ac.abort();
        ac = new AbortController();
        try {
          const res = await searchStopsAndRoutes(q, ac.signal);
          if (ac.signal.aborted) return;
          sugEl.innerHTML = "";
          for (const s of res.stops.slice(0, 6)) {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "inline-sug-item";
            const name = localizedStopName(s.stop_name, s.stop_name_kn);
            b.textContent = s.stop_code ? `${name} (${s.stop_code})` : name;
            b.addEventListener("click", () => {
              inp.value = name;
              sugEl.classList.add("hidden");
              onPick(s);
            });
            sugEl.appendChild(b);
          }
          sugEl.classList.toggle("hidden", res.stops.length === 0);
        } catch {
          // Ignore
        }
      }, 200);
    });
  }

  private async calculate(): Promise<void> {
    const out = this.el.querySelector("#fare-out") as HTMLElement | null;
    if (!this.fromStop || !this.toStop) {
      if (out) {
        out.innerHTML = `<div class="placeholder-box">Select both boarding and destination stops.</div>`;
      }
      return;
    }
    if (out) {
      out.innerHTML = `<div class="placeholder-box">${escapeHtml(t("loading"))}</div>`;
    }
    try {
      const res = await fetchFare(
        this.fromStop.stop_id,
        this.toStop.stop_id,
        this.service,
        undefined,
        this.passengers
      );
      this.lastFare = res;
      this.renderFareResult(res);
    } catch (err) {
      if (out) {
        out.innerHTML = `<div class="placeholder-box">${escapeHtml(
          err instanceof Error ? err.message : "Fare lookup failed"
        )}</div>`;
      }
    }
  }

  private renderFareResult(res: FareResponse): void {
    const out = this.el.querySelector("#fare-out") as HTMLElement | null;
    if (!out) return;

    const sourceBadge = res.approximate
      ? `<span class="eta-chip eta-est">${escapeHtml(t("fare_approx_badge"))}</span>`
      : `<span class="eta-chip eta-live">${escapeHtml(t("fare_official_badge"))}</span>`;

    const paxLine =
      res.passengers > 1
        ? ` (${res.passengers} × &#8377;${res.unit_price})`
        : "";

    const routesList = res.routes_covering ?? [];
    const routesHtml =
      routesList.length > 0
        ? `<div class="sub-section-title">${escapeHtml(t("fare_routes_covering"))}</div>
           <div class="arrivals-list">
             ${routesList
               .map(
                 (r) => `
               <button type="button" class="arrival-row" data-fare-rid="${escapeHtml(r.route_id)}">
                 <div class="arrival-left">
                   <span class="route-badge">${escapeHtml(r.route_short_name)}</span>
                   <span class="arrival-dest">${escapeHtml(r.route_long_name || r.route_short_name)}</span>
                 </div>
                 <div class="arrival-right">${busTypeBadgeHtml(r.service_category)}</div>
               </button>`
               )
               .join("")}
           </div>`
        : `<p class="sheet-meta">${escapeHtml(t("fare_no_direct_routes"))}</p>`;

    out.innerHTML = `
      <div class="fare-result-box">
        <div class="fare-top-row">
          <div class="fare-amount">&#8377;${res.price}${paxLine}</div>
          ${sourceBadge}
        </div>
        <div class="sheet-meta">Fare for this trip &middot; ${escapeHtml(res.service.toUpperCase())} &middot; ~${res.distance_km} km</div>
        ${res.airport_note ? `<div class="banner banner-info">${escapeHtml(t("fare_airport_note"))}</div>` : ""}
        ${res.approximate && res.note ? `<div class="banner banner-warn">${escapeHtml(res.note)}</div>` : ""}
      </div>
      ${routesHtml}
    `;

    out.querySelectorAll<HTMLElement>("[data-fare-rid]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const rid = btn.dataset.fareRid;
        if (rid) {
          this.hide();
          this.callbacks.onSelectRoute(rid);
        }
      });
    });
  }

  private async renderChart(container: HTMLElement): Promise<void> {
    container.innerHTML = `<div class="placeholder-box">${escapeHtml(t("loading"))}</div>`;
    try {
      if (!this.chartCache) {
        this.chartCache = await fetchFareChart();
      }
      const c = this.chartCache;
      const kn = getLang() === "kn";
      const cards = c.categories
        .map(
          (cat) => `
        <div class="chart-card">
          <div class="chart-top">
            <strong>${escapeHtml(kn ? cat.name_kn : cat.name_en)}</strong>
            <span class="fare-range">&#8377;${cat.min_inr} – &#8377;${cat.max_inr}</span>
          </div>
          <p class="sheet-meta">${escapeHtml(kn ? cat.notes_kn : cat.notes_en)}</p>
        </div>`
        )
        .join("");

      const rules = (kn ? c.rules_kn : c.rules_en)
        .map((r) => `<li>${escapeHtml(r)}</li>`)
        .join("");

      container.innerHTML = `
        <div class="tool-card">
          ${cards}
          <ul class="mini-ul">${rules}</ul>
          <p class="sheet-meta">Source: ${escapeHtml(c.source)} &middot; Retrieved: ${escapeHtml(c.retrieved_date)}</p>
        </div>
      `;
    } catch (err) {
      container.innerHTML = `<div class="placeholder-box">${escapeHtml(
        err instanceof Error ? err.message : "Failed to load fare chart"
      )}</div>`;
    }
  }
}
