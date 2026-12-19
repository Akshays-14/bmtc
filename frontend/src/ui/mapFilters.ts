import { t } from "../i18n";
import {
  DEFAULT_MAP_FILTERS,
  getMapFilters,
  saveMapFilters,
  type MapFilterState,
} from "../state/storage";
import { BUS_TYPE_META } from "../types/bus";
import { escapeHtml } from "./helpers";

export interface FilterChipDef {
  id: string;
  labelKey: string;
  color?: string;
}

const CATEGORY_CHIPS: FilterChipDef[] = [
  { id: "regular", labelKey: "Regular", color: BUS_TYPE_META.ordinary.color },
  { id: "vajra", labelKey: "bus_vajra", color: BUS_TYPE_META.vajra.color },
  { id: "express", labelKey: "Express", color: "#0284c7" },
  { id: "vayu_vajra", labelKey: "bus_vayu_vajra", color: BUS_TYPE_META.vayu_vajra.color },
  { id: "feeder", labelKey: "bus_feeder", color: BUS_TYPE_META.feeder.color },
  { id: "ac", labelKey: "filter_ac", color: BUS_TYPE_META.ac_volvo.color },
  { id: "non_ac", labelKey: "filter_non_ac", color: BUS_TYPE_META.ordinary.color },
];

export class MapFiltersController {
  private barEl: HTMLElement;
  private emptyEl: HTMLElement;
  private state: MapFilterState;
  private counts: Record<string, number> = {};
  private depots: string[] = [];
  private showExtraControls = false;
  private onChanged: (state: MapFilterState) => void;
  private routeDebounce: number | null = null;

  constructor(onChanged: (state: MapFilterState) => void) {
    this.barEl = document.getElementById("map-filters-bar") as HTMLElement;
    this.emptyEl = document.getElementById("filter-empty-card") as HTMLElement;
    this.state = getMapFilters();
    this.onChanged = onChanged;
    this.render();
  }

  getState(): MapFilterState {
    return { ...this.state, types: [...this.state.types] };
  }

  updateLiveMeta(
    filterCounts: Record<string, number> | undefined,
    depots: string[] | undefined,
    visibleCount: number,
    totalCount: number
  ): void {
    if (filterCounts) this.counts = filterCounts;
    if (depots) this.depots = depots;
    this.render();

    const hasActiveFilters =
      this.state.types.length > 0 ||
      Boolean(this.state.routeQuery.trim()) ||
      Boolean(this.state.depot.trim()) ||
      !this.state.inServiceOnly;

    if (visibleCount === 0 && (hasActiveFilters || totalCount > 0)) {
      this.emptyEl.innerHTML = `
        <span>${t("filter_empty_area")}</span>
        <button type="button" class="act-pill act-pill-primary" id="clear-filters-btn">${t("filter_clear")}</button>
      `;
      this.emptyEl.classList.remove("hidden");
      this.emptyEl.querySelector("#clear-filters-btn")?.addEventListener("click", () => {
        this.clearAll();
      });
    } else {
      this.emptyEl.classList.add("hidden");
    }
  }

  clearAll(): void {
    this.state = { ...DEFAULT_MAP_FILTERS, types: [] };
    saveMapFilters(this.state);
    this.render();
    this.onChanged(this.getState());
  }

  rerender(): void {
    this.render();
  }

  private commit(): void {
    saveMapFilters(this.state);
    this.render();
    this.onChanged(this.getState());
  }

  private chipLabel(def: FilterChipDef): string {
    if (def.id === "regular") return t("filter_regular");
    if (def.id === "express") return t("filter_express");
    if (def.id === "ac") return t("filter_ac");
    if (def.id === "non_ac") return t("filter_non_ac");
    if (def.id === "vajra") return t("filter_vajra_ac");
    const meta = (BUS_TYPE_META as Record<string, { label: string; label_kn?: string }>)[def.id];
    if (meta) {
      return document.documentElement.lang === "kn" && meta.label_kn ? meta.label_kn : meta.label;
    }
    return def.id;
  }

  private render(): void {
    const activeSet = new Set(this.state.types);
    const hasCounts = Object.keys(this.counts).length > 0;
    const allCount = this.counts.all;

    // Compact live summary bar: Regular n · Vajra (AC) n · Express n · Filters
    const summaryDefs: Array<{ id: string; label: string; dot: string }> = [
      { id: "regular", label: t("filter_regular"), dot: BUS_TYPE_META.ordinary.color },
      { id: "vajra", label: t("filter_vajra_ac"), dot: BUS_TYPE_META.vajra.color },
      { id: "express", label: t("filter_express"), dot: "#0284c7" },
    ];
    const summaryParts = summaryDefs
      .filter((d) => !hasCounts || (this.counts[d.id] ?? 0) > 0 || activeSet.has(d.id))
      .map((d) => {
        const cnt = this.counts[d.id];
        const active = activeSet.has(d.id);
        return `
          <button type="button" class="filter-chip ${active ? "is-active" : ""}" data-filter-type="${d.id}">
            <span class="fc-dot" style="background:${d.dot}"></span>
            <span>${d.label}</span>
            ${cnt !== undefined ? `<span class="fc-cnt">${cnt.toLocaleString()}</span>` : ""}
          </button>
        `;
      });

    const visibleExtraChips = CATEGORY_CHIPS.filter((c) => {
      if (["regular", "vajra", "express"].includes(c.id)) return false;
      if (activeSet.has(c.id)) return true;
      if (!hasCounts) return false;
      return (this.counts[c.id] ?? 0) > 0;
    });

    const allBtnHtml = `
      <button type="button" class="filter-chip ${activeSet.size === 0 ? "is-active" : ""}" data-filter-type="all">
        ${t("filter_all")}${allCount !== undefined ? ` <span class="fc-cnt">${allCount.toLocaleString()}</span>` : ""}
      </button>
    `;

    const filtersBtnActive =
      this.showExtraControls ||
      Boolean(this.state.routeQuery.trim()) ||
      Boolean(this.state.depot.trim()) ||
      !this.state.inServiceOnly ||
      Array.from(activeSet).some((x) => !["regular", "vajra", "express"].includes(x));

    const filtersToggleHtml = `
      <button type="button" class="filter-chip ${filtersBtnActive ? "is-active-soft" : ""}" id="filter-route-toggle" aria-expanded="${this.showExtraControls}">
        <span>&#9776; ${escapeHtml(t("filter_filters"))}${this.state.routeQuery.trim() ? `: ${escapeHtml(this.state.routeQuery.trim())}` : ""}</span>
      </button>
    `;

    const extraChipsHtml = visibleExtraChips
      .map((c) => {
        const cnt = this.counts[c.id];
        const active = activeSet.has(c.id);
        return `
          <button type="button" class="filter-chip ${active ? "is-active" : ""}" data-filter-type="${c.id}">
            ${c.color ? `<span class="fc-dot" style="background:${c.color}"></span>` : ""}
            <span>${this.chipLabel(c)}</span>
            ${cnt !== undefined ? `<span class="fc-cnt">${cnt.toLocaleString()}</span>` : ""}
          </button>
        `;
      })
      .join("");

    const inSvcHtml = `
      <button type="button" class="filter-chip ${this.state.inServiceOnly ? "is-active-soft" : ""}" id="filter-insvc-btn">
        ${t("filter_in_service")}
      </button>
    `;

    const electricAvail = (this.counts.electric ?? 0) > 0;
    const lowFloorAvail = (this.counts.low_floor ?? 0) > 0;

    const extraDrawerHtml = this.showExtraControls
      ? `<div class="filter-drawer-card">
          <div class="filter-scroll-row">
            ${extraChipsHtml}
            ${inSvcHtml}
          </div>
          <div class="filter-unavailable-row">
            <span class="filter-unavail-chip">${electricAvail ? `Electric: ${this.counts.electric}` : "Electric: not available from the feed"}</span>
            <span class="filter-unavail-chip">${lowFloorAvail ? `Low floor: ${this.counts.low_floor}` : "Low floor: not available from the feed"}</span>
          </div>
          <div class="filter-extra-row">
            <input id="filter-route-inp" class="filter-mini-inp" type="search" value="${this.state.routeQuery.replaceAll('"', "&quot;")}" placeholder="${t("filter_route_ph")}" aria-label="${t("filter_route_ph")}" />
            ${
              this.depots.length > 0
                ? `<select id="filter-depot-sel" class="filter-mini-inp" aria-label="${t("filter_all_depots")}">
                    <option value="">${t("filter_all_depots")}</option>
                    ${this.depots
                      .map(
                        (d) =>
                          `<option value="${d.replaceAll('"', "&quot;")}" ${this.state.depot === d ? "selected" : ""}>${d}</option>`
                      )
                      .join("")}
                  </select>`
                : ""
            }
          </div>
        </div>`
      : "";

    this.barEl.innerHTML = `
      <div class="filter-scroll-row counts-pill-row">
        ${allBtnHtml}
        ${summaryParts.join("")}
        ${filtersToggleHtml}
      </div>
      ${extraDrawerHtml}
    `;

    this.barEl.querySelectorAll<HTMLElement>("[data-filter-type]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tok = btn.dataset.filterType || "all";
        if (tok === "all") {
          this.state.types = [];
        } else {
          const next = new Set(this.state.types);
          if (next.has(tok)) next.delete(tok);
          else next.add(tok);
          this.state.types = Array.from(next);
        }
        this.commit();
      });
    });

    this.barEl.querySelector("#filter-insvc-btn")?.addEventListener("click", () => {
      this.state.inServiceOnly = !this.state.inServiceOnly;
      this.commit();
    });

    this.barEl.querySelector("#filter-route-toggle")?.addEventListener("click", () => {
      this.showExtraControls = !this.showExtraControls;
      this.render();
      if (this.showExtraControls) {
        (this.barEl.querySelector("#filter-route-inp") as HTMLInputElement | null)?.focus();
      }
    });

    const routeInp = this.barEl.querySelector("#filter-route-inp") as HTMLInputElement | null;
    routeInp?.addEventListener("input", () => {
      this.state.routeQuery = routeInp.value;
      saveMapFilters(this.state);
      if (this.routeDebounce !== null) window.clearTimeout(this.routeDebounce);
      this.routeDebounce = window.setTimeout(() => {
        this.onChanged(this.getState());
      }, 250);
    });

    const depotSel = this.barEl.querySelector("#filter-depot-sel") as HTMLSelectElement | null;
    depotSel?.addEventListener("change", () => {
      this.state.depot = depotSel.value;
      this.commit();
    });
  }
}
