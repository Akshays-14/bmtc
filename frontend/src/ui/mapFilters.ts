import { t } from "../i18n";
import {
  DEFAULT_MAP_FILTERS,
  getMapFilters,
  saveMapFilters,
  type MapFilterState,
} from "../state/storage";
import { BUS_TYPE_META } from "../types/bus";

export interface FilterChipDef {
  id: string;
  labelKey: string;
  color?: string;
}

const CATEGORY_CHIPS: FilterChipDef[] = [
  { id: "ac", labelKey: "filter_ac", color: BUS_TYPE_META.ac_volvo.color },
  { id: "non_ac", labelKey: "filter_non_ac", color: BUS_TYPE_META.ordinary.color },
  { id: "ordinary", labelKey: "bus_ordinary", color: BUS_TYPE_META.ordinary.color },
  { id: "vajra", labelKey: "bus_vajra", color: BUS_TYPE_META.vajra.color },
  { id: "vayu_vajra", labelKey: "bus_vayu_vajra", color: BUS_TYPE_META.vayu_vajra.color },
  { id: "electric", labelKey: "bus_electric", color: BUS_TYPE_META.electric.color },
  { id: "low_floor", labelKey: "bus_low_floor", color: BUS_TYPE_META.low_floor.color },
  { id: "feeder", labelKey: "bus_feeder", color: BUS_TYPE_META.feeder.color },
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
    if (def.id === "ac") return t("filter_ac");
    if (def.id === "non_ac") return t("filter_non_ac");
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

    const visibleChips = CATEGORY_CHIPS.filter((c) => {
      if (activeSet.has(c.id)) return true;
      if (!hasCounts) return false;
      return (this.counts[c.id] ?? 0) > 0;
    });

    const allBtnHtml = `
      <button type="button" class="filter-chip ${activeSet.size === 0 ? "is-active" : ""}" data-filter-type="all">
        ${t("filter_all")}${allCount !== undefined ? ` <span class="fc-cnt">${allCount}</span>` : ""}
      </button>
    `;

    const chipsHtml = visibleChips
      .map((c) => {
        const cnt = this.counts[c.id];
        const active = activeSet.has(c.id);
        return `
          <button type="button" class="filter-chip ${active ? "is-active" : ""}" data-filter-type="${c.id}">
            ${c.color ? `<span class="fc-dot" style="background:${c.color}"></span>` : ""}
            <span>${this.chipLabel(c)}</span>
            ${cnt !== undefined ? `<span class="fc-cnt">${cnt}</span>` : ""}
          </button>
        `;
      })
      .join("");

    const inSvcHtml = `
      <button type="button" class="filter-chip ${this.state.inServiceOnly ? "is-active-soft" : ""}" id="filter-insvc-btn">
        ${t("filter_in_service")}
      </button>
    `;

    const routeBtnActive = this.showExtraControls || Boolean(this.state.routeQuery.trim()) || Boolean(this.state.depot.trim());
    const routeToggleHtml = `
      <button type="button" class="filter-chip ${routeBtnActive ? "is-active-soft" : ""}" id="filter-route-toggle">
        ${t("filter_route_btn")}${this.state.routeQuery.trim() ? `: ${this.state.routeQuery.trim()}` : ""}
      </button>
    `;

    const hasFeedMissingTypes =
      hasCounts &&
      (this.counts.electric ?? 0) === 0 &&
      (this.counts.low_floor ?? 0) === 0;

    const extraRowHtml = this.showExtraControls
      ? `<div class="filter-extra-row">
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
          ${hasFeedMissingTypes ? `<span class="sheet-meta filter-note-pill">${t("filter_unavailable_feed")}</span>` : ""}
        </div>`
      : "";

    this.barEl.innerHTML = `
      <div class="filter-scroll-row">
        ${allBtnHtml}
        ${chipsHtml}
        ${inSvcHtml}
        ${routeToggleHtml}
      </div>
      ${extraRowHtml}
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
