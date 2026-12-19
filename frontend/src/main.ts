import "maplibre-gl/dist/maplibre-gl.css";
import "./styles.css";

import maplibregl from "maplibre-gl";
import {
  fetchBusDetail,
  fetchLiveBusesWithFallback,
  fetchMetaConfig,
  fetchRouteLive,
  fetchStopArrivals,
  fetchStopsGeoJSON,
  fetchVersionInfo,
  reportClientError,
} from "./api/client";
import { LiveDeltaStreamClient } from "./api/liveStream";
import { APP_CONFIG, DEFAULT_MODEL_SET } from "./config";
import { getLang, localizedStopName, setLang, t } from "./i18n";
import type { Bus3DCustomLayer } from "./map/bus3dLayer";
import { BusAnimator } from "./map/busAnimator";
import {
  applyBusLayerFilter,
  initBusLayer,
  setBusLayerClassicMode,
} from "./map/busLayer";
import {
  buildPlanBoardableMap,
  type FocusModeState,
} from "./map/focusFilter";
import {
  clearRouteLayer,
  drawPlanOption,
  drawRouteDetail,
  initRouteLayer,
} from "./map/routeLayer";
import {
  initStopsLayer,
  setStopsClassicMode,
  setStopsData,
  type SelectedStop,
} from "./map/stopsLayer";
import {
  bindLocateButton,
  getLastUserCoords,
  initUserLocationLayer,
  requestBrowserLocation,
} from "./map/userLocation";
import {
  dismissOnboarding,
  getClassicMode,
  getDarkTextWeight,
  getEnable3dBuses,
  getFavoriteRoutes,
  getFavoriteStops,
  getHomePlace,
  getReduceMotion,
  getTheme,
  getWatchedBus,
  getWorkPlace,
  isOnboardingDismissed,
} from "./state/storage";
import type { StopSearchItem, StopsGeoJSON } from "./types/api";
import type { Bus } from "./types/bus";
import { BusSheetController } from "./ui/busSheet";
import { FareSheetController } from "./ui/fareSheet";
import { cartoonIcon, escapeHtml } from "./ui/helpers";
import { initLegend } from "./ui/legend";
import { MapFiltersController } from "./ui/mapFilters";
import { MoreSheetController } from "./ui/moreSheet";
import { NearbySheetController } from "./ui/nearbySheet";
import { PlanSheetController } from "./ui/planSheet";
import { RouteSheetController } from "./ui/routeSheet";
import { initSearchBar, type StopSearchAction } from "./ui/searchBar";
import { StatusBannerController } from "./ui/statusBanner";
import { StopCardController } from "./ui/stopCard";

type NavTab = "map" | "nearby" | "plan" | "fare" | "more";

const FALLBACK_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  sources: {},
  layers: [
    {
      id: "fallback-background",
      type: "background",
      paint: { "background-color": "#eef2f6" },
    },
  ],
};

function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  if (import.meta.env.DEV) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker
      .getRegistrations()
      .then(async (regs) => {
        const hadRegs = regs.length > 0;
        await Promise.all(regs.map((r) => r.unregister()));
        if ("caches" in window) {
          const keys = await caches.keys();
          await Promise.all(
            keys.filter((k) => k.startsWith("bmtc-live-")).map((k) => caches.delete(k))
          );
        }
        if ((hadController || hadRegs) && !sessionStorage.getItem("bmtc_dev_sw_cleared")) {
          sessionStorage.setItem("bmtc_dev_sw_cleared", "1");
          window.location.reload();
        }
      })
      .catch(() => undefined);
    return;
  }
  const bar = document.getElementById("sw-update-bar");
  const showUpdateBar = (reg: ServiceWorkerRegistration) => {
    if (!bar || !reg.waiting) return;
    bar.innerHTML = `<span>${t("sw_update_ready")}</span> <button type="button" class="act-pill act-pill-primary" id="sw-reload-btn">${t("sw_reload")}</button>`;
    bar.classList.remove("hidden");
    bar.querySelector("#sw-reload-btn")?.addEventListener("click", () => {
      reg.waiting?.postMessage({ type: "SKIP_WAITING" });
    });
  };

  let refreshing = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (refreshing) return;
    refreshing = true;
    window.location.reload();
  });

  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js")
      .then((reg) => {
        if (reg.waiting && navigator.serviceWorker.controller) {
          showUpdateBar(reg);
        }
        reg.addEventListener("updatefound", () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener("statechange", () => {
            if (nw.state === "installed" && navigator.serviceWorker.controller) {
              showUpdateBar(reg);
            }
          });
        });
      })
      .catch(() => {
        // Non-fatal
      });
  });
}

function getVisibleBbox(
  map: maplibregl.Map
): [number, number, number, number] {
  const b = map.getBounds();
  return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
}

function applyStaticI18n(
  langBtn: HTMLButtonElement,
  creditPrefix: HTMLElement
): void {
  document.querySelectorAll<HTMLElement>("[data-i18n]").forEach((el) => {
    const key = el.dataset.i18n;
    if (key) el.textContent = t(key);
  });
  langBtn.textContent = getLang() === "en" ? "ಕನ್ನಡ" : "EN";
  creditPrefix.textContent = t("credit_prefix");
}

function bootstrap(): void {
  const earlyQs = new URLSearchParams(window.location.search);
  const earlyLocal =
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1";
  const earlyParamSet = earlyQs.get("modelSet");
  const earlySet: "original" | "private" =
    earlyLocal && (earlyParamSet === "private" || earlyParamSet === "original")
      ? earlyParamSet
      : earlyLocal
        ? DEFAULT_MODEL_SET
        : "original";
  if (earlyQs.get("models") === "1") {
    void import("./map/modelGallery").then((m) =>
      m.mountModelGallery({ modelSet: earlySet, dracoDecoderPath: "/assets/draco/" })
    );
    return;
  }

  registerServiceWorker();

  document.documentElement.dataset.theme = getTheme();
  document.documentElement.dataset.darkWeight = getDarkTextWeight();
  document.documentElement.dataset.lang = getLang();
  document.documentElement.dataset.reduceMotion = getReduceMotion() ? "1" : "0";
  if (getClassicMode()) {
    document.documentElement.dataset.classic = "1";
  }

  const banners = new StatusBannerController();
  const legend = initLegend();

  const map = new maplibregl.Map({
    container: "map",
    style: APP_CONFIG.tileStyleUrl,
    center: APP_CONFIG.bengaluruCenter,
    zoom: APP_CONFIG.defaultZoom,
    minZoom: 9,
    maxZoom: 19,
    attributionControl: false,
  });

  map.addControl(
    new maplibregl.AttributionControl({ compact: true }),
    "bottom-left"
  );
  map.addControl(
    new maplibregl.NavigationControl({ showCompass: true, showZoom: true }),
    "top-right"
  );

  const activeRoutePill = document.getElementById(
    "active-route-pill"
  ) as HTMLElement;
  const activeRouteOpen = document.getElementById(
    "active-route-open"
  ) as HTMLButtonElement;
  const activeRouteLabel = document.getElementById(
    "active-route-label"
  ) as HTMLElement;
  const clearRouteBtn = document.getElementById(
    "clear-route-btn"
  ) as HTMLButtonElement;
  const focusShowAllBtn = document.getElementById(
    "focus-show-all-btn"
  ) as HTMLButtonElement | null;
  const liveCountBadge = document.getElementById(
    "live-count-badge"
  ) as HTMLElement;
  const favChipsBar = document.getElementById("fav-chips-bar") as HTMLElement;
  const langPillBtn = document.getElementById(
    "lang-pill-btn"
  ) as HTMLButtonElement;
  const creditPrefixEl = document.getElementById(
    "credit-prefix"
  ) as HTMLElement;

  let liveAbort: AbortController | null = null;
  let pollTimer: number | null = null;
  let moveEndTimer: number | null = null;
  let layersReady = false;
  let styleFallbackApplied = false;
  let pendingStops: StopsGeoJSON | null = null;
  let pendingBuses: Bus[] | null = null;
  let lastVisibleCount = 0;
  let activeFocusMode: FocusModeState = { kind: "none" };

  function applyFocusMode(next: FocusModeState): void {
    activeFocusMode = next;
    animator.setFocusMode(next);
    if (focusShowAllBtn) {
      if (next.kind === "none") {
        focusShowAllBtn.classList.add("hidden");
      } else {
        focusShowAllBtn.classList.remove("hidden");
        focusShowAllBtn.textContent = next.showAllBuses ? "Focus mode" : "Show all buses";
        focusShowAllBtn.setAttribute("aria-pressed", next.showAllBuses ? "true" : "false");
      }
    }
  }

  async function refreshPlanFocusBoardable(
    option: import("./types/api").PlanOption,
    requestedLegIdx?: number,
  ): Promise<void> {
    if (!option.legs || option.legs.length === 0) return;
    let legIdx = requestedLegIdx ?? 0;
    if (requestedLegIdx === undefined && option.legs.length > 1) {
      const uc = getLastUserCoords();
      if (uc) {
        const bs1 = option.legs[1].board_stop;
        const d1 = Math.hypot(
          (uc.lat - bs1.lat) * 111320,
          (uc.lon - bs1.lon) * 111320 * Math.cos((uc.lat * Math.PI) / 180),
        );
        if (d1 <= 450) legIdx = 1;
      }
    }
    legIdx = Math.max(0, Math.min(option.legs.length - 1, legIdx));
    const leg = option.legs[legIdx];

    const initialMap = buildPlanBoardableMap(leg, null, null, pendingBuses ?? [], 1800);
    applyFocusMode({
      kind: "plan",
      option,
      activeLegIdx: legIdx,
      boardableByVeh: initialMap,
      showAllBuses: false,
    });

    const [arrRes, rLiveRes] = await Promise.all([
      fetchStopArrivals(leg.board_stop.stop_id).catch(() => null),
      fetchRouteLive(leg.route_id).catch(() => null),
    ]);
    if (activeFocusMode.kind !== "plan" || activeFocusMode.option !== option) return;
    const enriched = buildPlanBoardableMap(
      leg,
      arrRes,
      rLiveRes,
      pendingBuses ?? [],
      1800,
    );
    applyFocusMode({
      kind: "plan",
      option,
      activeLegIdx: legIdx,
      boardableByVeh: enriched,
      showAllBuses: activeFocusMode.showAllBuses,
    });
  }
  const launchParams = new URLSearchParams(window.location.search);
  const isLocalHost =
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1";
  const devParamModelSet = isLocalHost ? launchParams.get("modelSet") : null;

  let mapPickMode: "from" | "to" | null = null;
  let trackedVehicleNo: string | null = null;
  let pinPopup: maplibregl.Popup | null = null;
  let stepPopup: maplibregl.Popup | null = null;
  let lastAlertKey = "";
  let enable3dFeatureFlag = true;
  let max3dBuses = 400;
  let activeModelSet: "original" | "private" =
    devParamModelSet === "private" || devParamModelSet === "original"
      ? devParamModelSet
      : isLocalHost
        ? DEFAULT_MODEL_SET
        : "original";
  let modelManifestUrl =
    activeModelSet === "private"
      ? "/assets/models-private/models.json"
      : "/assets/models-original/models.json";
  let dracoDecoderPath = "/assets/draco/";
  let layer3d: Bus3DCustomLayer | null = null;
  let loading3dPromise: Promise<void> | null = null;
  const animator = new BusAnimator(map);
  animator.setReduceMotion(getReduceMotion());
  const watchBanner = document.getElementById("watch-alert-banner") as HTMLElement;
  const offlineBadge = document.getElementById("offline-badge") as HTMLElement;
  const privateBadge = document.getElementById("private-model-badge");
  const onboardingCard = document.getElementById("onboarding-card");

  const syncPrivateBadge = () => {
    if (!privateBadge) return;
    // Moved to More -> About in Phase 7 S0 so map chrome stays uncluttered.
    privateBadge.classList.add("hidden");
  };
  syncPrivateBadge();

  if (onboardingCard && !isOnboardingDismissed() && launchParams.get("bench") !== "1") {
    onboardingCard.innerHTML = `
      <div>
        <strong>${cartoonIcon("ic-bus-side", 16)} ${escapeHtml(t("onboarding_title"))}</strong>
        <p>${escapeHtml(t("onboarding_body"))}</p>
      </div>
      <button type="button" class="act-pill act-pill-primary" id="onboarding-close-btn">${escapeHtml(t("onboarding_dismiss"))}</button>
    `;
    onboardingCard.classList.remove("hidden");
    onboardingCard
      .querySelector("#onboarding-close-btn")
      ?.addEventListener("click", () => {
        dismissOnboarding();
        onboardingCard.classList.add("hidden");
      });
  }

  function getTrackPadding(assumeBusOpen = false): maplibregl.PaddingOptions {
    const busEl = document.getElementById("bus-sheet");
    const busOpen = assumeBusOpen || Boolean(busEl && !busEl.classList.contains("hidden"));
    const estH = busEl?.offsetHeight ? busEl.offsetHeight + 28 : 320;
    const sheetH = busOpen ? Math.min(window.innerHeight * 0.48, Math.max(260, estH)) : 0;
    return {
      top: 96,
      bottom: Math.max(84, sheetH),
      left: 16,
      right: 16,
    };
  }

  function easeBuildingExtrusions(): void {
    try {
      const layers = map.getStyle()?.layers ?? [];
      for (const l of layers) {
        if (l.type === "fill-extrusion") {
          map.setPaintProperty(l.id, "fill-extrusion-opacity", 0.28);
        }
      }
    } catch {
      // Style may be minimal fallback
    }
  }

  const syncOnlineBadge = (shouldRefresh = true) => {
    const offline = !navigator.onLine;
    offlineBadge.textContent = offline ? t("offline_badge") : "";
    offlineBadge.classList.toggle("hidden", !offline);
    if (!offline && shouldRefresh) {
      void refreshLiveBuses();
    }
  };
  window.addEventListener("online", () => syncOnlineBadge(true));
  window.addEventListener("offline", () => syncOnlineBadge(false));
  window.addEventListener("error", (ev) => {
    if (ev.message) reportClientError(ev.message, "window", ev.lineno);
  });
  window.addEventListener("unhandledrejection", (ev) => {
    const msg = ev.reason instanceof Error ? ev.reason.message : String(ev.reason || "Promise rejection");
    reportClientError(msg, "promise");
  });
  syncOnlineBadge(false);

  const mapFilters = new MapFiltersController((nextState) => {
    if (layersReady) {
      applyBusLayerFilter(map, nextState);
    }
    void refreshLiveBuses();
  });

  function hideAllSheets(): void {
    stopCard.hide();
    busSheet.hide();
    routeSheet.hide();
    nearbySheet.hide();
    planSheet.hide();
    fareSheet.hide();
    moreSheet.hide();
  }

  function setActiveNavTab(tab: NavTab): void {
    document.querySelectorAll<HTMLElement>(".nav-tab").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.tab === tab);
    });
  }

  function openStop(stop: SelectedStop): void {
    hideAllSheets();
    setActiveNavTab("map");
    map.flyTo({
      center: [stop.lon, stop.lat],
      zoom: Math.max(map.getZoom(), 15.5),
      duration: 600,
    });
    stopCard.show(stop);
  }

  async function openRoute(routeId: string): Promise<void> {
    hideAllSheets();
    setActiveNavTab("map");
    await routeSheet.show(routeId);
  }

  function openBus(vehicleNo: string): void {
    hideAllSheets();
    setActiveNavTab("map");
    animator.setSelectedVehicle(vehicleNo);
    void busSheet.show(vehicleNo);
    const match = pendingBuses?.find(
      (b) => b.vehicle_no.toUpperCase() === vehicleNo.toUpperCase(),
    );
    if (match) {
      map.easeTo({
        center: [match.lon, match.lat],
        zoom: Math.max(map.getZoom(), 16.2),
        pitch: Math.max(map.getPitch(), 50),
        padding: getTrackPadding(true),
        duration: 500,
      });
    } else if (map.getPitch() < 45) {
      map.easeTo({ pitch: 50, padding: getTrackPadding(true), duration: 400 });
    }
  }

  async function handleStopAction(
    stop: StopSearchItem,
    action: StopSearchAction,
    firstRouteId?: string
  ): Promise<void> {
    hideAllSheets();
    if (action === "directions") {
      setActiveNavTab("plan");
      planSheet.openDirectionsTo(stop);
    } else if (action === "from") {
      setActiveNavTab("plan");
      planSheet.openWithEndpoint("from", stop);
    } else if (action === "to") {
      setActiveNavTab("plan");
      planSheet.openWithEndpoint("to", stop);
    } else if (action === "fare") {
      setActiveNavTab("fare");
      fareSheet.showForStops(null, stop);
    } else if (action === "timetable") {
      setActiveNavTab("more");
      if (firstRouteId) {
        moreSheet.openTimetableForRoute(
          {
            route_id: firstRouteId,
            route_short_name: firstRouteId,
            route_long_name: "",
            route_desc: "",
          },
          stop.stop_id
        );
      } else {
        try {
          const arr = await fetchStopArrivals(stop.stop_id);
          if (arr.routes.length > 0) {
            moreSheet.openTimetableForRoute(arr.routes[0], stop.stop_id);
            return;
          }
        } catch {
          // Fall back to empty timetable view
        }
        moreSheet.show("timetable");
      }
    } else {
      openStop({
        id: stop.stop_id,
        name: stop.stop_name,
        name_kn: stop.stop_name_kn,
        lat: stop.lat,
        lon: stop.lon,
      });
    }
  }

  function renderFavoritesBar(): void {
    const home = getHomePlace();
    const work = getWorkPlace();
    const stops = getFavoriteStops();
    const routes = getFavoriteRoutes();
    if (!home && !work && stops.length === 0 && routes.length === 0) {
      favChipsBar.classList.add("hidden");
      favChipsBar.innerHTML = "";
      return;
    }
    favChipsBar.innerHTML = "";

    const addPlaceChip = (label: string, stop: StopSearchItem, extraCls = "") => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `fav-chip ${extraCls}`;
      b.textContent = label;
      b.addEventListener("click", () => {
        void handleStopAction(stop, "directions");
      });
      favChipsBar.appendChild(b);
    };

    if (home) {
      addPlaceChip(
        `${t("place_home")}: ${localizedStopName(home.stop_name, home.stop_name_kn)}`,
        {
          stop_id: home.stop_id,
          stop_code: "",
          stop_name: home.stop_name,
          stop_name_kn: home.stop_name_kn,
          lat: home.lat,
          lon: home.lon,
        },
        "fav-chip-place"
      );
    }
    if (work) {
      addPlaceChip(
        `${t("place_work")}: ${localizedStopName(work.stop_name, work.stop_name_kn)}`,
        {
          stop_id: work.stop_id,
          stop_code: "",
          stop_name: work.stop_name,
          stop_name_kn: work.stop_name_kn,
          lat: work.lat,
          lon: work.lon,
        },
        "fav-chip-place"
      );
    }

    for (const r of routes.slice(0, 3)) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "fav-chip fav-chip-route";
      b.textContent = `★ ${r.route_short_name}`;
      b.addEventListener("click", () => {
        void openRoute(r.route_id);
      });
      favChipsBar.appendChild(b);
    }
    for (const s of stops.slice(0, 3)) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "fav-chip";
      b.textContent = `★ ${localizedStopName(s.stop_name, s.stop_name_kn)}`;
      b.addEventListener("click", () => {
        openStop({
          id: s.stop_id,
          name: s.stop_name,
          name_kn: s.stop_name_kn,
          lat: s.lat,
          lon: s.lon,
        });
      });
      favChipsBar.appendChild(b);
    }
    favChipsBar.classList.remove("hidden");
  }

  const stopCard = new StopCardController({
    onSelectRoute: (routeId) => {
      void openRoute(routeId);
    },
    onStopAction: (stop, act, firstRouteId) => {
      void handleStopAction(stop, act, firstRouteId);
    },
    onFavoritesChanged: renderFavoritesBar,
    onStaleChange: (stale, age) => banners.setStale(stale, age),
  });

  const busSheet = new BusSheetController({
    onOpenRoute: (routeId) => {
      void openRoute(routeId);
    },
    onToggleTrack: (veh, lat, lon) => {
      trackedVehicleNo = veh;
      animator.setSelectedVehicle(veh);
      if (veh && lat !== undefined && lon !== undefined) {
        map.easeTo({
          center: [lon, lat],
          zoom: Math.max(map.getZoom(), 16.6),
          pitch: 45,
          padding: getTrackPadding(),
          duration: 500,
        });
      }
    },
    isTracking: (veh) => trackedVehicleNo === veh,
    onWatchChanged: () => {
      void checkWatchedBusAlert();
    },
    onClose: () => {
      animator.setSelectedVehicle(trackedVehicleNo);
    },
    onStaleChange: (stale, age) => banners.setStale(stale, age),
  });

  const routeSheet = new RouteSheetController({
    onRouteLoaded: (detail, dirId, explicitDirection) => {
      if (layersReady) {
        drawRouteDetail(map, detail, explicitDirection ? dirId : undefined);
      }
      if (detail.shapes?.[0]?.coordinates) {
        animator.setRouteShapeCoords(detail.route_id, detail.shapes[0].coordinates);
      }
      applyFocusMode({
        kind: "route",
        routeId: detail.route_id,
        routeNo: detail.route_short_name,
        directionId: explicitDirection ? dirId : null,
        showAllBuses: false,
      });
      activeRouteLabel.textContent = `Route ${detail.route_short_name}`;
      activeRoutePill.classList.remove("hidden");
    },
    onSelectStop: openStop,
    onClose: () => {},
    onFavoritesChanged: renderFavoritesBar,
    onStaleChange: (stale, age) => banners.setStale(stale, age),
  });

  const locateBtn = document.getElementById("locate-btn") as HTMLButtonElement;
  bindLocateButton(
    locateBtn,
    map,
    (msg) => banners.showError(msg, 6500),
    () => {
      banners.clearError();
      const nearbyEl = document.getElementById("nearby-sheet");
      if (nearbyEl && !nearbyEl.classList.contains("hidden")) {
        void nearbySheet.show([map.getCenter().lng, map.getCenter().lat]);
      }
    }
  );

  const nearbySheet = new NearbySheetController(
    openStop,
    () => locateBtn.click(),
    (stale, age) => banners.setStale(stale, age)
  );

  const fareSheet = new FareSheetController({
    onSelectRoute: (rid) => {
      void openRoute(rid);
    },
    onRequestLocation: (cb) => {
      requestBrowserLocation(map, cb, (msg) => banners.showError(msg, 6000));
    },
  });

  const planSheet = new PlanSheetController({
    onShowOptionOnMap: (option, legIdx) => {
      hideAllSheets();
      setActiveNavTab("map");
      if (layersReady) {
        drawPlanOption(map, option);
      }
      void refreshPlanFocusBoardable(option, legIdx);
      const routeNames = option.legs.map((l) => l.route_no).join(" → ");
      activeRouteLabel.textContent = `${routeNames} (₹${option.fare.price})`;
      activeRoutePill.classList.remove("hidden");
    },
    onStartMapPick: (which) => {
      mapPickMode = which;
      setActiveNavTab("map");
      banners.setPickHint(t("plan_pick_hint", { which: which.toUpperCase() }));
    },
    onRequestLocation: (cb) => {
      requestBrowserLocation(map, cb, (msg) => banners.showError(msg, 6000));
    },
    onOpenFare: (fromStop, toStop) => {
      hideAllSheets();
      setActiveNavTab("fare");
      fareSheet.showForStops(fromStop, toStop);
    },
    onGetMapCenter: () => {
      const c = map.getCenter();
      return [c.lng, c.lat];
    },
    onPreviewStep: (lat, lon, label) => {
      hideAllSheets();
      setActiveNavTab("map");
      if (stepPopup) {
        stepPopup.remove();
        stepPopup = null;
      }
      map.flyTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 15.6), duration: 500 });
      stepPopup = new maplibregl.Popup({ closeOnClick: true })
        .setLngLat([lon, lat])
        .setText(label)
        .addTo(map);
    },
  });

  const moreSheet = new MoreSheetController({
    onLangChanged: () => refreshAllLanguageText(),
    onSelectRoute: (rid) => {
      void openRoute(rid);
    },
    onPlacesChanged: () => renderFavoritesBar(),
    onReduceMotionChanged: (enabled) => {
      document.documentElement.dataset.reduceMotion = enabled ? "1" : "0";
      animator.setReduceMotion(enabled);
    },
    onThemeChanged: (theme) => {
      document.documentElement.dataset.theme = theme;
    },
    onDarkWeightChanged: (weight) => {
      document.documentElement.dataset.darkWeight = weight;
    },
    onClassicModeChanged: (classic) => {
      if (classic) document.documentElement.dataset.classic = "1";
      else delete document.documentElement.dataset.classic;
      if (layersReady) {
        setBusLayerClassicMode(map, classic);
        setStopsClassicMode(map, classic);
      }
    },
    onEnable3dChanged: (enabled) => {
      if (!enable3dFeatureFlag) return;
      if (enabled) {
        void maybeInit3DLayer(true);
      }
      if (layer3d) {
        layer3d.setEnabled(enabled);
        if (pendingBuses) animator.ingest(pendingBuses);
      }
    },
    is3dFeatureEnabled: () => enable3dFeatureFlag,
    getModelSet: () => activeModelSet,
  });

  const search = initSearchBar({
    onStopAction: (stop, act) => {
      void handleStopAction(stop, act);
    },
    onSelectRoute: (route) => {
      void openRoute(route.route_id);
    },
    onSelectVehicle: (veh) => {
      map.flyTo({
        center: [veh.lon, veh.lat],
        zoom: Math.max(map.getZoom(), 15),
        duration: 600,
      });
      openBus(veh.vehicle_no);
    },
    onTripQuery: (fromQ, toQ) => {
      hideAllSheets();
      setActiveNavTab("plan");
      void planSheet.openTripFromQuery(fromQ, toQ);
    },
    onGetUserCoords: () => getLastUserCoords(),
    onError: (msg) => banners.showError(msg),
  });

  function showMapPinPopup(lat: number, lon: number): void {
    if (pinPopup) {
      pinPopup.remove();
      pinPopup = null;
    }
    const container = document.createElement("div");
    container.className = "pin-popup";
    container.innerHTML = `
      <div class="pin-title">${lat.toFixed(4)}, ${lon.toFixed(4)}</div>
      <div class="pin-btns">
        <button type="button" class="act-pill act-pill-primary" data-pin="from">${t("act_from_here")}</button>
        <button type="button" class="act-pill" data-pin="to">${t("act_to_here")}</button>
      </div>
    `;
    container.querySelectorAll<HTMLElement>("[data-pin]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const which = btn.dataset.pin === "from" ? "from" : "to";
        pinPopup?.remove();
        pinPopup = null;
        hideAllSheets();
        setActiveNavTab("plan");
        planSheet.setPickedPoint(which, lat, lon);
      });
    });

    pinPopup = new maplibregl.Popup({ closeOnClick: true, offset: 12 })
      .setLngLat([lon, lat])
      .setDOMContent(container)
      .addTo(map);
  }

  // Long-press on map (touch/mouse) or right-click drops a From/To pin
  const mapEl = map.getCanvasContainer();
  let longPressTimer: number | null = null;
  let downPos: { x: number; y: number } | null = null;

  mapEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    downPos = { x: e.clientX, y: e.clientY };
    if (longPressTimer !== null) window.clearTimeout(longPressTimer);
    longPressTimer = window.setTimeout(() => {
      if (!downPos) return;
      const rect = mapEl.getBoundingClientRect();
      const lngLat = map.unproject([downPos.x - rect.left, downPos.y - rect.top]);
      showMapPinPopup(lngLat.lat, lngLat.lng);
      longPressTimer = null;
    }, 550);
  });

  mapEl.addEventListener("pointermove", (e) => {
    if (!downPos || longPressTimer === null) return;
    if (Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 8) {
      window.clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  });

  const cancelLongPress = () => {
    if (longPressTimer !== null) {
      window.clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    downPos = null;
  };
  mapEl.addEventListener("pointerup", cancelLongPress);
  mapEl.addEventListener("pointercancel", cancelLongPress);

  map.on("contextmenu", (e) => {
    showMapPinPopup(e.lngLat.lat, e.lngLat.lng);
  });

  function refreshAllLanguageText(): void {
    applyStaticI18n(langPillBtn, creditPrefixEl);
    search.refreshPlaceholder();
    legend.rerender();
    mapFilters.rerender();
    renderFavoritesBar();
    stopCard.rerenderIfVisible();
    if (!navigator.onLine) {
      offlineBadge.textContent = t("offline_badge");
    }
    liveCountBadge.textContent = t("buses_in_view", { n: lastVisibleCount });
  }

  langPillBtn.addEventListener("click", () => {
    const nextLang = getLang() === "en" ? "kn" : "en";
    setLang(nextLang);
    document.documentElement.dataset.lang = nextLang;
    refreshAllLanguageText();
  });

  refreshAllLanguageText();

  activeRouteOpen.addEventListener("click", () => {
    hideAllSheets();
    routeSheet.reopenCurrent();
  });

  focusShowAllBtn?.addEventListener("click", () => {
    if (activeFocusMode.kind === "none") return;
    applyFocusMode({
      ...activeFocusMode,
      showAllBuses: !activeFocusMode.showAllBuses,
    });
  });

  clearRouteBtn.addEventListener("click", () => {
    if (layersReady) {
      clearRouteLayer(map);
    }
    applyFocusMode({ kind: "none" });
    activeRoutePill.classList.add("hidden");
    activeRouteLabel.textContent = "";
    routeSheet.hide();
    search.clear();
  });

  document.querySelectorAll<HTMLElement>(".nav-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = (btn.dataset.tab as NavTab) || "map";
      setActiveNavTab(tab);
      hideAllSheets();
      mapPickMode = null;
      banners.setPickHint(null);
      if (tab === "nearby") {
        const c = map.getCenter();
        void nearbySheet.show([c.lng, c.lat]);
      } else if (tab === "plan") {
        planSheet.show();
      } else if (tab === "fare") {
        fareSheet.show();
      } else if (tab === "more") {
        moreSheet.show();
      }
    });
  });

  map.on("click", (e) => {
    if (!mapPickMode) return;
    const which = mapPickMode;
    mapPickMode = null;
    banners.setPickHint(null);
    setActiveNavTab("plan");
    planSheet.setPickedPoint(which, e.lngLat.lat, e.lngLat.lng);
  });

  function shouldLoad3DNow(forceZoomBypass = false): boolean {
    if (!layersReady || !metaLoaded || !enable3dFeatureFlag || layer3d || loading3dPromise) {
      return false;
    }
    const qs = new URLSearchParams(window.location.search);
    if (qs.get("bench") === "1") return true;
    if (!getEnable3dBuses()) return false;
    return forceZoomBypass ? map.getZoom() >= 14.5 : map.getZoom() >= 14.5;
  }

  function maybeInit3DLayer(forceZoomBypass = false): Promise<void> | null {
    if (!shouldLoad3DNow(forceZoomBypass)) return loading3dPromise;
    const qs = new URLSearchParams(window.location.search);
    const forcedBadManifest = qs.get("force3dFail") === "1";
    loading3dPromise = import("./map/bus3dLayer")
      .then(({ Bus3DCustomLayer }) => {
        if (!layersReady || layer3d || !enable3dFeatureFlag) return;
        const effectiveMax =
          activeModelSet === "private" ? Math.min(max3dBuses || 150, 150) : max3dBuses;
        layer3d = new Bus3DCustomLayer({
          maxBuses: effectiveMax,
          modelSet: activeModelSet,
          manifestUrl: forcedBadManifest
            ? "/assets/models-original/nonexistent.json"
            : modelManifestUrl,
          dracoDecoderPath,
          onCappedDotsChanged: (capped) => animator.setDotFallbackVehicles(capped),
          onFallback: (reason) => {
            if (reason === "webgl2_unavailable") {
              banners.showError(t("fallback_3d_webgl2"), 6500);
            } else if (reason === "low_fps") {
              banners.showError(t("fallback_3d_low_fps"), 6500);
            } else {
              banners.showError(t("fallback_3d_failed"), 6500);
            }
            if (pendingBuses) animator.ingest(pendingBuses);
          },
        });
        layer3d.setEnabled(qs.get("bench") === "1" ? true : getEnable3dBuses());
        layer3d.setReduceMotion(getReduceMotion());
        map.addLayer(layer3d);
        animator.attach3DLayer(layer3d, () => mapFilters.getState());
        if (pendingBuses) animator.ingest(pendingBuses);
      })
      .catch(() => {
        banners.showError(t("fallback_3d_failed"), 6500);
      });
    return loading3dPromise;
  }

  let metaLoaded = false;

  function ensureLayersInitialized(): void {
    if (layersReady && map.getSource("live-buses")) return;
    easeBuildingExtrusions();
    initRouteLayer(map, openStop);
    initStopsLayer(map, openStop);
    initUserLocationLayer(map);
    initBusLayer(map, openBus);
    setBusLayerClassicMode(map, getClassicMode());
    setStopsClassicMode(map, getClassicMode());

    layersReady = true;
    applyBusLayerFilter(map, mapFilters.getState());
    if (metaLoaded) {
      void maybeInit3DLayer();
    }

    (window as unknown as Record<string, unknown>).__bmtcGet3DStats = () =>
      layer3d?.getStats() ?? null;

    if (pendingStops) setStopsData(map, pendingStops);
    if (pendingBuses) animator.ingest(pendingBuses);

    const qs = new URLSearchParams(window.location.search);
    if (qs.get("bench") === "1") {
      const runBench = (count = 6000, durationMs = 2000) =>
        animator.runSyntheticBenchmark(count, durationMs);
      (window as unknown as Record<string, unknown>).__bmtcRun6kBench = runBench;

      if (!document.getElementById("bench-box")) {
        map.jumpTo({ center: APP_CONFIG.bengaluruCenter, zoom: 16.8, pitch: 45 });
        const box = document.createElement("div");
        box.id = "bench-box";
        box.style.cssText =
          "position:fixed;left:10px;bottom:108px;z-index:35;background:#0f172a;color:#fff;padding:8px 12px;border-radius:10px;font-size:12px;box-shadow:0 4px 12px rgba(0,0,0,.25);max-width:360px;";
        box.innerHTML = `<div style="font-weight:700">6,000-bus + 3D WebGL Benchmark (${escapeHtml(activeModelSet)})</div><div id="bench-result">Waiting for 3D GLB load…</div>`;
        document.body.appendChild(box);
        const startWhenReady = () => {
          const st = layer3d?.getStats();
          if (
            !layer3d ||
            (layer3d.isEnabled() && !st?.modelsLoaded && !st?.fallbackReason)
          ) {
            window.setTimeout(startWhenReady, 250);
            return;
          }
          void runBench(6000, 2000).then((res) => {
            const out = document.getElementById("bench-result");
            if (out) out.textContent = JSON.stringify(res);
          });
        };
        window.setTimeout(startWhenReady, 400);
      }
    }
  }

  const styleTimeout = window.setTimeout(() => {
    if (!layersReady && !styleFallbackApplied) {
      styleFallbackApplied = true;
      banners.showError(
        "Basemap tiles slow or blocked; showing transit overlay.",
        5000
      );
      map.setStyle(FALLBACK_STYLE);
    }
  }, 6000);

  map.on("style.load", () => {
    window.clearTimeout(styleTimeout);
    ensureLayersInitialized();
  });

  async function checkWatchedBusAlert(): Promise<void> {
    const watched = getWatchedBus();
    if (!watched) {
      watchBanner.classList.add("hidden");
      return;
    }
    try {
      const detail = await fetchBusDetail(watched.vehicle_no);
      const nextStop = detail.bus.upcoming_stops?.[0];
      const stopsAway = nextStop?.stops_away;
      const etaMin =
        nextStop && nextStop.eta_seconds !== undefined
          ? Math.max(1, Math.round(nextStop.eta_seconds / 60))
          : null;
      const statusTxt = `${t("watching_bus")}: ${detail.bus.vehicle_no}${detail.bus.route_no ? ` (${detail.bus.route_no})` : ""}${nextStop ? ` → ${localizedStopName(nextStop.stop_name, nextStop.stop_name_kn)}${etaMin !== null ? ` (${etaMin} min)` : ""}` : ""}`;
      watchBanner.textContent = statusTxt;
      watchBanner.classList.remove("hidden");

      if (
        APP_CONFIG.enableArrivalAlerts &&
        watched.alert_stops_threshold > 0 &&
        nextStop &&
        stopsAway !== null &&
        stopsAway !== undefined &&
        stopsAway <= watched.alert_stops_threshold
      ) {
        const key = `${detail.bus.vehicle_no}:${nextStop.stop_id}:${stopsAway}`;
        if (key !== lastAlertKey) {
          lastAlertKey = key;
          const msg = t("alert_arriving_msg", {
            veh: detail.bus.vehicle_no,
            route: detail.bus.route_no || "—",
            n: stopsAway,
          });
          watchBanner.textContent = msg;
          if ("Notification" in window && Notification.permission === "granted") {
            new Notification("BMTC Live", { body: msg });
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  async function refreshLiveBuses(): Promise<void> {
    if (document.hidden || !navigator.onLine) return;
    if (liveAbort) {
      liveAbort.abort();
    }
    const controller = new AbortController();
    liveAbort = controller;
    try {
      const bbox = getVisibleBbox(map);
      const filters = mapFilters.getState();
      const watched = getWatchedBus();
      const result = await fetchLiveBusesWithFallback(bbox, controller.signal, {
        types: filters.types,
        route: filters.routeQuery,
        depot: filters.depot,
        includeOutOfService: !filters.inServiceOnly,
        selectedVehicle: trackedVehicleNo ?? watched?.vehicle_no ?? null,
      });
      const data = result.response;
      if (controller.signal.aborted) return;
      pendingBuses = data.buses;
      if (layersReady) {
        animator.ingest(data.buses);
        applyBusLayerFilter(map, filters);
      }
      lastVisibleCount = data.count;
      liveCountBadge.textContent = t("buses_in_view", { n: data.count });
      mapFilters.updateLiveMeta(
        data.filter_counts,
        data.depots,
        data.count,
        data.total_count
      );
      banners.setSourceBanner(
        result.sourceLabel,
        result.backendDown,
        result.activeTier !== "backend_api" || data.source === "reclaim_gtfs_rt"
      );
      banners.setStale(data.stale, data.age_seconds);

      if (trackedVehicleNo) {
        const match = data.buses.find((b) => b.vehicle_no === trackedVehicleNo);
        if (match) {
          map.easeTo({
            center: [match.lon, match.lat],
            padding: getTrackPadding(),
            duration: 650,
          });
        }
      }
      if (watched) {
        void checkWatchedBusAlert();
      } else {
        watchBanner.classList.add("hidden");
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      banners.showError(
        err instanceof Error ? err.message : "Failed to refresh live buses.",
        5000
      );
    }
  }

  function getVisibleTuple(): [number, number, number, number] {
    const b = map.getBounds();
    return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  }

  let streamUpdateLatencyMs = 0;
  const streamClient = new LiveDeltaStreamClient(
    (ev) => {
      if (document.hidden || !navigator.onLine) return;
      streamUpdateLatencyMs = ev.latencyMs;
      pendingBuses = ev.buses;
      const filters = mapFilters.getState();
      if (layersReady) {
        animator.ingest(ev.buses);
        applyBusLayerFilter(map, filters);
      }
      const inView = streamClient.getCachedBusesInBbox(getVisibleTuple());
      lastVisibleCount = inView.length;
      liveCountBadge.textContent = t("buses_in_view", { n: inView.length });
      mapFilters.updateLiveMeta(
        ev.counts,
        undefined,
        inView.length,
        ev.totalCount,
      );
      banners.setSourceBanner("Live delta stream", false, false);
      banners.setStale(ev.stale, ev.ageSeconds);
      if (trackedVehicleNo) {
        const match = ev.buses.find((b) => b.vehicle_no === trackedVehicleNo);
        if (match) {
          map.easeTo({
            center: [match.lon, match.lat],
            padding: getTrackPadding(),
            duration: 650,
          });
        }
      }
      const watched = getWatchedBus();
      if (watched) void checkWatchedBusAlert();
      else watchBanner.classList.add("hidden");
    },
    () => {
      // Fallback to regular polling when SSE is unavailable (e.g. serverless Vercel)
      startPolling();
      void refreshLiveBuses();
    },
  );

  if (launchParams.get("perf") === "1") {
    const perfBox = document.createElement("div");
    perfBox.id = "perf-overlay";
    perfBox.style.cssText =
      "position:fixed;top:64px;right:12px;z-index:45;background:rgba(15,23,42,0.9);color:#e2e8f0;padding:8px 10px;border-radius:10px;border:1.5px solid #475569;font:500 11.5px/1.35 ui-monospace,monospace;pointer-events:none;box-shadow:0 3px 0 #020617;";
    document.body.appendChild(perfBox);
    window.setInterval(() => {
      const p = animator.getPerfMetrics();
      const s = streamClient.getMetrics();
      perfBox.textContent = `FPS ${p.fps} | Draw ${p.drawCalls} | Buses ${p.busesLoaded} | Cells ${s.activeCells} | ${(s.bytesPerSec / 1024).toFixed(1)} KB/s | ${streamUpdateLatencyMs}ms`;
    }, 500);
  }

  function startPolling(): void {
    if (pollTimer !== null) return;
    pollTimer = window.setInterval(() => {
      void refreshLiveBuses();
    }, APP_CONFIG.pollIntervalMs);
  }

  function stopPolling(): void {
    streamClient.close();
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
    if (liveAbort) {
      liveAbort.abort();
      liveAbort = null;
    }
  }

  function syncViewportFeed(): void {
    if (document.hidden || !navigator.onLine) return;
    const ctr = map.getCenter();
    const flt = mapFilters.getState();
    const bboxTuple = getVisibleTuple();
    if (streamClient.isSupportedAndActive()) {
      const cached = streamClient.getCachedBusesInBbox(bboxTuple);
      if (cached.length > 0 && layersReady) {
        liveCountBadge.textContent = t("buses_in_view", { n: cached.length });
        mapFilters.updateLiveMeta(undefined, undefined, cached.length, Math.max(cached.length, lastVisibleCount));
      }
      streamClient.updateViewport(
        bboxTuple,
        [ctr.lng, ctr.lat],
        !flt.inServiceOnly,
      );
    } else {
      void refreshLiveBuses();
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopPolling();
      animator.setPaused(true);
    } else {
      animator.setPaused(false);
      syncViewportFeed();
      if (!streamClient.isSupportedAndActive()) startPolling();
    }
  });

  map.on("error", () => {
    if (!layersReady && !styleFallbackApplied) {
      styleFallbackApplied = true;
      window.clearTimeout(styleTimeout);
      map.setStyle(FALLBACK_STYLE);
    }
  });

  map.on("zoomend", () => {
    void maybeInit3DLayer();
  });

  map.on("moveend", () => {
    if (moveEndTimer !== null) window.clearTimeout(moveEndTimer);
    moveEndTimer = window.setTimeout(() => {
      syncViewportFeed();
    }, 150);
  });

  if (!document.hidden) {
    syncViewportFeed();
    if (!streamClient.isSupportedAndActive()) startPolling();
  }

  void fetchMetaConfig()
    .then((meta) => {
      enable3dFeatureFlag = meta.enable_3d_buses;
      max3dBuses = meta.max_3d_buses || 400;
      if (!devParamModelSet) {
        activeModelSet =
          isLocalHost && meta.model_set === "private" ? "private" : activeModelSet === "private" && isLocalHost ? "private" : "original";
        if (activeModelSet === "original") {
          modelManifestUrl = meta.model_manifest_url || "/assets/models-original/models.json";
        }
      }
      dracoDecoderPath = meta.draco_decoder_path || "/assets/draco/";
      syncPrivateBadge();
    })
    .catch(() => {
      // Keep safe defaults
    })
    .finally(() => {
      metaLoaded = true;
      void maybeInit3DLayer();
      if (!enable3dFeatureFlag && layer3d) {
        layer3d.setEnabled(false);
        if (pendingBuses) animator.ingest(pendingBuses);
      }
    });

  let seenDbHash: string | null = null;
  void fetchVersionInfo()
    .then((ver) => {
      if (!ver.db_available) {
        banners.setVersionWarning(
          "Static schedule database is not attached on this host — live buses work via fallback; search/planner require backend DB."
        );
      } else if (ver.db_build_hash) {
        const stored = sessionStorage.getItem("bmtc_db_hash");
        if (stored && stored !== ver.db_build_hash) {
          banners.setVersionWarning(
            "Timetable data updated on server — reload to sync cached stops."
          );
        } else {
          banners.setVersionWarning(null);
        }
        seenDbHash = ver.db_build_hash;
        sessionStorage.setItem("bmtc_db_hash", seenDbHash);
      }
    })
    .catch(() => {
      // Backend version check optional in offline/proxy mode
    });

  if (window.location.hash.startsWith("#plan=")) {
    setActiveNavTab("plan");
    planSheet.restoreFromHash(window.location.hash);
  }

  void fetchStopsGeoJSON()
    .then((stopsGeo) => {
      pendingStops = stopsGeo;
      if (layersReady) {
        setStopsData(map, stopsGeo);
      }
    })
    .catch((err) => {
      banners.showError(
        err instanceof Error ? err.message : "Failed to load bus stops."
      );
    });
}

bootstrap();
