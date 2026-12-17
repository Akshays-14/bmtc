import { searchStopsAndRoutes } from "../api/client";
import { getLang, localizedBusTypeLabel, localizedStopName, t } from "../i18n";
import {
  getFavoriteStops,
  getHomePlace,
  getRecentBuses,
  getRecentTrips,
  getWorkPlace,
  type SavedStop,
} from "../state/storage";
import type {
  RouteSearchItem,
  StopSearchItem,
  VehicleSearchItem,
} from "../types/api";
import type { BusType } from "../types/bus";
import { busTypeBadgeHtml, cartoonIcon, escapeHtml } from "./helpers";

export type StopSearchAction =
  | "directions"
  | "from"
  | "to"
  | "fare"
  | "timetable"
  | "arrivals";

export interface SearchBarCallbacks {
  onStopAction: (stop: StopSearchItem, action: StopSearchAction) => void;
  onSelectRoute: (route: RouteSearchItem) => void;
  onSelectVehicle: (vehicle: VehicleSearchItem) => void;
  onTripQuery?: (fromQuery: string, toQuery: string) => void;
  onGetUserCoords?: () => { lat: number; lon: number } | null;
  onError: (message: string) => void;
}

export function parseTripQuery(q: string): { from: string; to: string } | null {
  const cleaned = q.trim().replace(/^from\s+/i, "").trim();
  const match = cleaned.match(/^(.+?)\s+(?:to|->|→)\s+(.+)$/i);
  if (!match) return null;
  const fromPart = match[1].trim();
  const toPart = match[2].trim();
  if (fromPart.length < 2 || toPart.length < 2) return null;
  return { from: fromPart, to: toPart };
}

type ResultEntry =
  | { kind: "trip"; from: string; to: string }
  | { kind: "vehicle"; item: VehicleSearchItem }
  | { kind: "route"; item: RouteSearchItem }
  | { kind: "stop"; item: StopSearchItem };

export function initSearchBar(callbacks: SearchBarCallbacks): {
  clear: () => void;
  refreshPlaceholder: () => void;
} {
  const wrap = document.getElementById("search-wrap") as HTMLElement;
  const input = document.getElementById("search-input") as HTMLInputElement;
  const clearBtn = document.getElementById("search-clear") as HTMLButtonElement;
  const resultsEl = document.getElementById("search-results") as HTMLElement;

  let debounceTimer: number | null = null;
  let activeController: AbortController | null = null;
  let entries: ResultEntry[] = [];
  let activeIndex = -1;

  function refreshPlaceholder(): void {
    input.placeholder = t("search_placeholder");
  }
  refreshPlaceholder();

  function hideResults(): void {
    resultsEl.classList.add("hidden");
    resultsEl.innerHTML = "";
    entries = [];
    activeIndex = -1;
  }

  function updateActiveHighlight(): void {
    const nodes = resultsEl.querySelectorAll<HTMLElement>(".search-item");
    nodes.forEach((node, idx) => {
      node.classList.toggle("is-active", idx === activeIndex);
      if (idx === activeIndex) {
        node.scrollIntoView({ block: "nearest" });
      }
    });
  }

  function selectEntry(entry: ResultEntry, stopAction: StopSearchAction = "arrivals"): void {
    hideResults();
    input.blur();
    clearBtn.classList.remove("hidden");
    if (entry.kind === "trip") {
      callbacks.onTripQuery?.(entry.from, entry.to);
    } else if (entry.kind === "vehicle") {
      input.value = entry.item.vehicle_no;
      callbacks.onSelectVehicle(entry.item);
    } else if (entry.kind === "route") {
      input.value = entry.item.route_short_name;
      callbacks.onSelectRoute(entry.item);
    } else {
      input.value = localizedStopName(
        entry.item.stop_name,
        entry.item.stop_name_kn
      );
      callbacks.onStopAction(entry.item, stopAction);
    }
  }

  function renderResults(
    stops: StopSearchItem[],
    routes: RouteSearchItem[],
    vehicles: VehicleSearchItem[],
    tripIntent: { from: string; to: string } | null = null
  ): void {
    resultsEl.innerHTML = "";
    entries = [];
    activeIndex = -1;

    if (tripIntent && callbacks.onTripQuery) {
      const idx = entries.length;
      entries.push({ kind: "trip", from: tripIntent.from, to: tripIntent.to });
      const tripBtn = document.createElement("button");
      tripBtn.type = "button";
      tripBtn.className = "search-item search-trip-intent";
      tripBtn.setAttribute("role", "option");
      tripBtn.innerHTML = `
        <span class="stop-badge">${cartoonIcon("ic-from-pin", 14)} PLAN</span>
        <span class="search-item-text">
          <span class="search-item-primary">${escapeHtml(tripIntent.from)} &rarr; ${escapeHtml(tripIntent.to)}</span>
          <span class="search-item-sub">${escapeHtml(t("plan_find"))}</span>
        </span>
      `;
      tripBtn.addEventListener("click", () => selectEntry(entries[idx]));
      resultsEl.appendChild(tripBtn);
    }

    if (stops.length === 0 && routes.length === 0 && vehicles.length === 0 && !tripIntent) {
      const empty = document.createElement("div");
      empty.className = "search-empty";
      empty.textContent = t("search_empty");
      resultsEl.appendChild(empty);
      resultsEl.classList.remove("hidden");
      return;
    }

    if (stops.length > 0) {
      const hdr = document.createElement("div");
      hdr.className = "search-group-title";
      hdr.textContent = t("group_stops");
      resultsEl.appendChild(hdr);

      for (const s of stops) {
        const idx = entries.length;
        entries.push({ kind: "stop", item: s });

        const card = document.createElement("div");
        card.className = "search-stop-card search-item";
        card.setAttribute("role", "option");

        const topBtn = document.createElement("button");
        topBtn.type = "button";
        topBtn.className = "search-stop-main";

        const badge = document.createElement("span");
        badge.className = "stop-badge";
        badge.innerHTML = `${cartoonIcon("ic-stop-sign", 13)} STOP`;

        const textWrap = document.createElement("span");
        textWrap.className = "search-item-text";
        const primary = document.createElement("span");
        primary.className = "search-item-primary";
        primary.textContent = localizedStopName(s.stop_name, s.stop_name_kn);
        const sub = document.createElement("span");
        sub.className = "search-item-sub";
        const metaParts: string[] = [];
        if (s.area_hint) metaParts.push(s.area_hint);
        if (s.route_count && s.route_count > 0) metaParts.push(`${s.route_count} routes`);
        if (typeof s.soonest_eta_seconds === "number") {
          const mins = Math.max(1, Math.round(s.soonest_eta_seconds / 60));
          metaParts.push(`Next ~${mins}m`);
        } else if (s.live_arrivals_count && s.live_arrivals_count > 0) {
          metaParts.push(`${s.live_arrivals_count} live`);
        } else if (s.stop_name_kn && localizedStopName(s.stop_name, s.stop_name_kn) !== s.stop_name) {
          metaParts.push(s.stop_name);
        } else if (s.stop_code) {
          metaParts.push(`Code ${s.stop_code}`);
        }
        sub.textContent = metaParts.join(" · ") || s.stop_id;

        textWrap.appendChild(primary);
        textWrap.appendChild(sub);
        topBtn.appendChild(badge);
        topBtn.appendChild(textWrap);
        topBtn.addEventListener("click", () => selectEntry(entries[idx], "arrivals"));

        const actionsRow = document.createElement("div");
        actionsRow.className = "stop-actions-row";
        const actionDefs: Array<{ act: StopSearchAction; labelKey: string; primary?: boolean }> = [
          { act: "directions", labelKey: "act_directions", primary: true },
          { act: "from", labelKey: "act_from_here" },
          { act: "to", labelKey: "act_to_here" },
          { act: "fare", labelKey: "act_fare" },
          { act: "timetable", labelKey: "act_timetable" },
          { act: "arrivals", labelKey: "act_arrivals" },
        ];
        for (const ad of actionDefs) {
          const ab = document.createElement("button");
          ab.type = "button";
          ab.className = ad.primary ? "act-pill act-pill-primary" : "act-pill";
          ab.textContent = t(ad.labelKey);
          ab.addEventListener("click", (e) => {
            e.stopPropagation();
            selectEntry(entries[idx], ad.act);
          });
          actionsRow.appendChild(ab);
        }

        card.appendChild(topBtn);
        card.appendChild(actionsRow);
        resultsEl.appendChild(card);
      }
    }

    if (routes.length > 0) {
      const hdr = document.createElement("div");
      hdr.className = "search-group-title";
      hdr.textContent = t("group_routes");
      resultsEl.appendChild(hdr);

      for (const r of routes) {
        const idx = entries.length;
        entries.push({ kind: "route", item: r });
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "search-item";
        btn.setAttribute("role", "option");

        const badge = document.createElement("span");
        badge.className = "route-badge";
        badge.textContent = r.route_short_name;

        const textWrap = document.createElement("span");
        textWrap.className = "search-item-text";
        const primary = document.createElement("span");
        primary.className = "search-item-primary";
        const useKn = getLang() === "kn" && Boolean(r.route_long_name_kn);
        primary.textContent =
          (useKn && r.route_long_name_kn ? r.route_long_name_kn : r.route_long_name) ||
          r.route_short_name;
        textWrap.appendChild(primary);
        if (r.route_desc || r.bus_type || (r.live_count && r.live_count > 0) || (useKn && r.route_long_name_kn_derived)) {
          const sub = document.createElement("span");
          sub.className = "search-item-sub";
          const parts: string[] = [];
          if (r.bus_type) parts.push(localizedBusTypeLabel(r.bus_type));
          if (r.live_count && r.live_count > 0) parts.push(`${r.live_count} live`);
          if (r.route_desc) parts.push(r.route_desc);
          if (useKn && r.route_long_name_kn_derived) parts.push(t("route_kn_derived"));
          sub.textContent = parts.join(" · ");
          textWrap.appendChild(sub);
        }

        btn.appendChild(badge);
        btn.appendChild(textWrap);
        btn.addEventListener("click", () => selectEntry(entries[idx]));
        resultsEl.appendChild(btn);
      }
    }

    if (vehicles.length > 0) {
      const hdr = document.createElement("div");
      hdr.className = "search-group-title";
      hdr.textContent = t("group_vehicles");
      resultsEl.appendChild(hdr);

      for (const v of vehicles) {
        const idx = entries.length;
        entries.push({ kind: "vehicle", item: v });
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "search-item";
        btn.setAttribute("role", "option");

        const badge = document.createElement("span");
        badge.className = "veh-badge";
        badge.textContent = v.vehicle_no;

        const textWrap = document.createElement("span");
        textWrap.className = "search-item-text";
        const primary = document.createElement("span");
        primary.className = "search-item-primary";
        primary.textContent = v.route_no
          ? v.destination
            ? `Route ${v.route_no} → ${v.destination}`
            : `Route ${v.route_no}`
          : "Live Bus";
        const sub = document.createElement("span");
        sub.className = "search-item-sub";
        const ageText =
          typeof v.fix_age_seconds === "number"
            ? `${Math.max(0, Math.round(v.fix_age_seconds))}s ago`
            : "";
        sub.innerHTML = `${busTypeBadgeHtml(v.bus_type)} ${escapeHtml(ageText)}`;
        textWrap.appendChild(primary);
        textWrap.appendChild(sub);

        btn.appendChild(badge);
        btn.appendChild(textWrap);
        btn.addEventListener("click", () => selectEntry(entries[idx]));
        resultsEl.appendChild(btn);
      }
    }

    resultsEl.classList.remove("hidden");
  }

  function renderEmptyFocusState(): void {
    const home = getHomePlace();
    const work = getWorkPlace();
    const favs = getFavoriteStops();
    const recents = getRecentTrips();
    const recBuses = getRecentBuses();

    resultsEl.innerHTML = "";
    entries = [];
    activeIndex = -1;

    const savedPlaces: Array<{ label: string; stop: SavedStop }> = [];
    if (home) savedPlaces.push({ label: `${t("place_home")}: ${localizedStopName(home.stop_name, home.stop_name_kn)}`, stop: home });
    if (work) savedPlaces.push({ label: `${t("place_work")}: ${localizedStopName(work.stop_name, work.stop_name_kn)}`, stop: work });
    for (const f of favs.slice(0, 4)) {
      if (home?.stop_id === f.stop_id || work?.stop_id === f.stop_id) continue;
      savedPlaces.push({ label: `★ ${localizedStopName(f.stop_name, f.stop_name_kn)}`, stop: f });
    }

    if (savedPlaces.length > 0) {
      const hdr = document.createElement("div");
      hdr.className = "search-group-title";
      hdr.textContent = t("group_places");
      resultsEl.appendChild(hdr);
      for (const sp of savedPlaces) {
        const stopItem: StopSearchItem = {
          stop_id: sp.stop.stop_id,
          stop_code: "",
          stop_name: sp.stop.stop_name,
          stop_name_kn: sp.stop.stop_name_kn,
          lat: sp.stop.lat,
          lon: sp.stop.lon,
        };
        const idx = entries.length;
        entries.push({ kind: "stop", item: stopItem });
        const row = document.createElement("div");
        row.className = "search-stop-card search-item";
        const topBtn = document.createElement("button");
        topBtn.type = "button";
        topBtn.className = "search-stop-main";
        topBtn.innerHTML = `<span class="stop-badge">${cartoonIcon("ic-star", 13)} PLACE</span><span class="search-item-text"><span class="search-item-primary">${escapeHtml(sp.label)}</span></span>`;
        topBtn.addEventListener("click", () => selectEntry(entries[idx], "directions"));
        row.appendChild(topBtn);
        resultsEl.appendChild(row);
      }
    }

    if (recents.length > 0 && callbacks.onTripQuery) {
      const hdr = document.createElement("div");
      hdr.className = "search-group-title";
      hdr.textContent = t("plan_recent");
      resultsEl.appendChild(hdr);
      const wrapChips = document.createElement("div");
      wrapChips.className = "recent-chips search-quick-chips";
      for (const rt of recents.slice(0, 4)) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chip-btn";
        chip.textContent = `${rt.fromLabel} → ${rt.toLabel}`;
        chip.addEventListener("click", () => {
          hideResults();
          callbacks.onTripQuery?.(rt.fromRef || rt.fromLabel, rt.toRef || rt.toLabel);
        });
        wrapChips.appendChild(chip);
      }
      resultsEl.appendChild(wrapChips);
    }

    if (recBuses.length > 0) {
      const hdr = document.createElement("div");
      hdr.className = "search-group-title";
      hdr.textContent = t("recent_buses");
      resultsEl.appendChild(hdr);

      for (const rb of recBuses) {
        const idx = entries.length;
        const vehItem: VehicleSearchItem = {
          vehicle_no: rb.vehicle_no,
          route_no: rb.route_no,
          route_id: rb.route_id,
          bus_type: (rb.bus_type || "unknown") as BusType,
          in_service: true,
          lat: rb.lat,
          lon: rb.lon,
        };
        entries.push({ kind: "vehicle", item: vehItem });
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "search-item";
        const badge = document.createElement("span");
        badge.className = "veh-badge";
        badge.textContent = rb.vehicle_no;
        const tw = document.createElement("span");
        tw.className = "search-item-text";
        const pr = document.createElement("span");
        pr.className = "search-item-primary";
        pr.textContent = rb.route_no ? `Route ${rb.route_no}` : "Recent Bus";
        tw.appendChild(pr);
        btn.appendChild(badge);
        btn.appendChild(tw);
        btn.addEventListener("click", () => selectEntry(entries[idx]));
        resultsEl.appendChild(btn);
      }
    }

    // Popular Bengaluru hubs + natural-language search tip
    const popWrap = document.createElement("div");
    popWrap.className = "search-tips-wrap";
    const hubs = ["Majestic", "Silk Board", "Hebbal", "KR Market", "Whitefield", "Airport"];
    popWrap.innerHTML = `<div class="search-tips-note">${escapeHtml(t("search_empty_tips"))}</div>`;
    const chipsRow = document.createElement("div");
    chipsRow.className = "recent-chips search-quick-chips";
    for (const h of hubs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chip-btn";
      btn.textContent = h;
      btn.addEventListener("click", () => {
        input.value = h;
        clearBtn.classList.remove("hidden");
        void runQuery(h);
      });
      chipsRow.appendChild(btn);
    }
    popWrap.appendChild(chipsRow);
    resultsEl.appendChild(popWrap);
    resultsEl.classList.remove("hidden");
  }

  async function runQuery(q: string): Promise<void> {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    const trimmed = q.trim();
    if (!trimmed) {
      renderEmptyFocusState();
      return;
    }

    const tripIntent = parseTripQuery(trimmed);
    const controller = new AbortController();
    activeController = controller;
    try {
      const coords = callbacks.onGetUserCoords?.() ?? null;
      const data = await searchStopsAndRoutes(trimmed, controller.signal, coords);
      if (controller.signal.aborted) return;
      renderResults(data.stops, data.routes, data.vehicles ?? [], tripIntent);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      callbacks.onError(
        err instanceof Error ? err.message : "Search request failed."
      );
    }
  }

  input.addEventListener("focus", () => {
    if (!input.value.trim()) {
      renderEmptyFocusState();
    }
  });

  input.addEventListener("input", () => {
    const val = input.value;
    clearBtn.classList.toggle("hidden", val.length === 0);
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
    }
    debounceTimer = window.setTimeout(() => {
      void runQuery(val);
    }, 200);
  });

  input.addEventListener("keydown", (e) => {
    if (resultsEl.classList.contains("hidden") || entries.length === 0) {
      if (e.key === "Escape") {
        hideResults();
        input.blur();
      }
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      activeIndex = (activeIndex + 1) % entries.length;
      updateActiveHighlight();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      activeIndex = (activeIndex - 1 + entries.length) % entries.length;
      updateActiveHighlight();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = activeIndex >= 0 ? entries[activeIndex] : entries[0];
      if (target) selectEntry(target, target.kind === "stop" ? "arrivals" : "arrivals");
    } else if (e.key === "Escape") {
      hideResults();
      input.blur();
    }
  });

  clearBtn.addEventListener("click", () => {
    input.value = "";
    clearBtn.classList.add("hidden");
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    hideResults();
    input.focus();
  });

  document.addEventListener("pointerdown", (e) => {
    if (!wrap.contains(e.target as Node)) {
      hideResults();
    }
  });

  return {
    clear: () => {
      input.value = "";
      clearBtn.classList.add("hidden");
      hideResults();
    },
    refreshPlaceholder,
  };
}
