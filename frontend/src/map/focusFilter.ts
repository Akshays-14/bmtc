import type { PlanLeg, PlanOption, RouteLiveResponse, StopArrivalsResponse } from "../types/api";
import type { Bus } from "../types/bus";

export interface BoardableBusInfo {
  etaSeconds: number;
  etaLabel: string;
  isNext: boolean;
}

export type FocusModeState =
  | { kind: "none" }
  | {
      kind: "route";
      routeId: string;
      routeNo: string;
      directionId: number | null;
      showAllBuses: boolean;
    }
  | {
      kind: "plan";
      option: PlanOption;
      activeLegIdx: number;
      boardableByVeh: Record<string, BoardableBusInfo>;
      showAllBuses: boolean;
    };

export interface EvaluatedFocus {
  focusMatch: boolean;
  dim: boolean;
  isNextBoardable: boolean;
  badgeText: string;
  dirColor: string | null;
}

function baseRouteId(rid: string | null | undefined): string {
  return (rid || "").split("~")[0].trim();
}

function approxDistM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const cosLat = Math.cos((lat1 * Math.PI) / 180);
  return Math.hypot((lat2 - lat1) * 111320, (lon2 - lon1) * 111320 * cosLat);
}

/**
 * Determine which live buses on a planned leg are still boardable:
 * - Same route & matching direction
 * - Upstream of the boarding stop (not yet passed it)
 * - Arriving at the boarding stop within maxEtaSec (~30 min)
 */
export function buildPlanBoardableMap(
  leg: PlanLeg,
  arrivalsRes: StopArrivalsResponse | null,
  routeLiveRes: RouteLiveResponse | null,
  livePool: Bus[],
  maxEtaSec = 1800,
): Record<string, BoardableBusInfo> {
  const candidates = new Map<string, number>();
  const legBase = baseRouteId(leg.route_id);
  const legNoUpper = (leg.route_no || "").trim().toUpperCase();

  // 1) Authoritative stop arrivals at board_stop directly indicate upstream ETAs <= maxEtaSec
  if (arrivalsRes?.arrivals) {
    for (const arr of arrivalsRes.arrivals) {
      if (!arr.vehicle_no || arr.eta_label === "SCHEDULED") continue;
      if (arr.eta_seconds < 0 || arr.eta_seconds > maxEtaSec) continue;
      const arrBase = baseRouteId(arr.route_id);
      const arrNo = (arr.route_no || "").trim().toUpperCase();
      if (arrBase !== legBase && arrNo !== legNoUpper) continue;
      if (
        arr.direction_id !== null &&
        arr.direction_id !== undefined &&
        arr.direction_id !== leg.direction_id
      ) {
        continue;
      }
      const prev = candidates.get(arr.vehicle_no);
      if (prev === undefined || arr.eta_seconds < prev) {
        candidates.set(arr.vehicle_no, arr.eta_seconds);
      }
    }
  }

  // 2) Route live positions with ordered stop sequences (board stop seq check)
  let boardSeq: number | null = null;
  if (routeLiveRes?.stop_etas?.[leg.board_stop.stop_id]) {
    const se = routeLiveRes.stop_etas[leg.board_stop.stop_id];
    if (typeof se.eta_seconds === "number" && se.vehicle_no && se.eta_seconds <= maxEtaSec) {
      const prev = candidates.get(se.vehicle_no);
      if (prev === undefined || se.eta_seconds < prev) {
        candidates.set(se.vehicle_no, se.eta_seconds);
      }
    }
  }
  const routePool = routeLiveRes?.buses?.length ? routeLiveRes.buses : livePool;
  for (const b of routePool) {
    if (b.in_service === false) continue;
    const bBase = baseRouteId(b.route_id);
    const bNo = (b.route_no || "").trim().toUpperCase();
    if (bBase !== legBase && bNo !== legNoUpper) continue;
    if (b.direction_id !== null && b.direction_id !== undefined && b.direction_id !== leg.direction_id) {
      continue;
    }
    const up = b.upcoming_stops ?? [];
    const boardIdx = up.findIndex((st) => st.stop_id === leg.board_stop.stop_id);
    if (boardIdx >= 0) {
      const etaS = up[boardIdx].eta_seconds;
      if (etaS >= 0 && etaS <= maxEtaSec) {
        const prev = candidates.get(b.vehicle_no);
        if (prev === undefined || etaS < prev) {
          candidates.set(b.vehicle_no, etaS);
        }
      }
      continue;
    }
    if (up.length > 0 && boardSeq !== null && b.nearest_stop_id === leg.board_stop.stop_id) {
      const dM = approxDistM(b.lat, b.lon, leg.board_stop.lat, leg.board_stop.lon);
      if (dM <= 180) {
        const etaS = Math.round(dM / 6.3);
        const prev = candidates.get(b.vehicle_no);
        if (prev === undefined || etaS < prev) candidates.set(b.vehicle_no, etaS);
      }
    }
  }

  // Fallback: if neither arrivals nor routeLive lists stops, preserve leg.live_eta when valid
  if (candidates.size === 0 && leg.live_eta?.vehicle_no && leg.live_eta.eta_seconds <= maxEtaSec) {
    candidates.set(leg.live_eta.vehicle_no, leg.live_eta.eta_seconds);
  }

  const sorted = Array.from(candidates.entries()).sort((a, b) => a[1] - b[1]);
  const out: Record<string, BoardableBusInfo> = {};
  sorted.forEach(([veh, etaS], i) => {
    const mins = Math.max(1, Math.round(etaS / 60));
    out[veh.toUpperCase()] = {
      etaSeconds: etaS,
      etaLabel: mins <= 1 ? "1 min" : `${mins} min`,
      isNext: i === 0,
    };
  });
  return out;
}

export function evaluateFocusBus(bus: Bus, focus: FocusModeState): EvaluatedFocus {
  if (focus.kind === "none" || focus.showAllBuses) {
    return {
      focusMatch: true,
      dim: false,
      isNextBoardable: false,
      badgeText: bus.route_no ?? "",
      dirColor: null,
    };
  }

  if (focus.kind === "route") {
    const matchRoute =
      (Boolean(bus.route_id) && baseRouteId(bus.route_id) === baseRouteId(focus.routeId)) ||
      (Boolean(bus.route_no) && bus.route_no!.toUpperCase() === focus.routeNo.toUpperCase());
    const matchDir =
      focus.directionId === null ||
      bus.direction_id === null ||
      bus.direction_id === undefined ||
      bus.direction_id === focus.directionId;
    const ok = matchRoute && matchDir;
    const dirCol = ok
      ? bus.direction_id === 1
        ? "#059669"
        : "#0284c7"
      : null;
    return {
      focusMatch: ok,
      dim: !ok,
      isNextBoardable: false,
      badgeText: bus.route_no ?? "",
      dirColor: dirCol,
    };
  }

  // focus.kind === "plan"
  const hit = focus.boardableByVeh[bus.vehicle_no.toUpperCase()];
  if (!hit) {
    return {
      focusMatch: false,
      dim: true,
      isNextBoardable: false,
      badgeText: "",
      dirColor: null,
    };
  }
  return {
    focusMatch: true,
    dim: false,
    isNextBoardable: hit.isNext,
    badgeText: `${bus.route_no || ""} · ${hit.etaLabel}`.trim(),
    dirColor: hit.isNext ? "#f97316" : "#0284c7",
  };
}

export function evaluatePlanDelayAndRerank(
  options: PlanOption[],
  baselineFirstEtaSec: number | null,
  currentFirstEtaSec: number | null,
  delayThresholdSec = 300,
): { options: PlanOption[]; betterOptionBanner: string | null } {
  if (!options || options.length === 0) {
    return { options, betterOptionBanner: null };
  }
  const firstOpt = options[0];
  const slipped =
    baselineFirstEtaSec !== null &&
    currentFirstEtaSec !== null &&
    currentFirstEtaSec - baselineFirstEtaSec > delayThresholdSec;
  const scheduledPassedNoLive =
    options.length > 1 &&
    !firstOpt.legs[0]?.live_eta &&
    options.slice(1).some((o) => Boolean(o.legs[0]?.live_eta));

  if (!slipped && !scheduledPassedNoLive) {
    return { options, betterOptionBanner: null };
  }

  const adjusted = options.map((opt, idx) => {
    if (idx === 0 && slipped && currentFirstEtaSec !== null && baselineFirstEtaSec !== null) {
      const extraMin = Math.round((currentFirstEtaSec - baselineFirstEtaSec) / 60);
      return { ...opt, duration_min: opt.duration_min + extraMin };
    }
    return opt;
  });

  const sorted = [...adjusted].sort((a, b) => {
    const aLive = a.legs[0]?.live_eta ? 0 : 1;
    const bLive = b.legs[0]?.live_eta ? 0 : 1;
    if (aLive !== bLive) return aLive - bLive;
    return a.duration_min - b.duration_min || a.transfers - b.transfers;
  });

  const reason = slipped
    ? `Better option now: recommended bus delayed by +${Math.round(((currentFirstEtaSec ?? 0) - (baselineFirstEtaSec ?? 0)) / 60)} min`
    : "Better option now: no live bus approaching first option; live route promoted";
  return { options: sorted, betterOptionBanner: reason };
}
