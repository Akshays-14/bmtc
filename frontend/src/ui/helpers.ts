import { formatEtaText, localizedBusTypeLabel, t } from "../i18n";
import { BUS_TYPE_META, type BusType, type EtaLabel } from "../types/bus";

export function escapeHtml(str: string): string {
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function cartoonIcon(id: string, size = 18, extraClass = ""): string {
  return `<svg class="c-icon ${extraClass}" width="${size}" height="${size}" aria-hidden="true"><use href="/assets/icons/cartoon-sprite.svg#${escapeHtml(id)}"/></svg>`;
}

export function drivingBusLoaderHtml(label?: string): string {
  return `
    <div class="driving-loader" role="status" aria-live="polite">
      <div class="driving-bus-anim">${cartoonIcon("ic-bus-side", 30)}</div>
      <span>${escapeHtml(label || t("loading"))}</span>
    </div>
  `;
}

export function cartoonEmptyHtml(text: string): string {
  return `
    <div class="cartoon-empty-box">
      ${cartoonIcon("ic-empty-mascot", 52, "mascot-bob")}
      <p>${escapeHtml(text)}</p>
    </div>
  `;
}

export function cartoonErrorHtml(text: string): string {
  return `
    <div class="cartoon-empty-box cartoon-error-box">
      ${cartoonIcon("ic-error-mascot", 52)}
      <p>${escapeHtml(text)}</p>
    </div>
  `;
}

export function etaBadgeHtml(etaSeconds: number, label: EtaLabel): string {
  const cls =
    label === "LIVE"
      ? "eta-live"
      : label === "ESTIMATED"
        ? "eta-est"
        : "eta-sched";
  const lblKey =
    label === "LIVE"
      ? "label_live"
      : label === "ESTIMATED"
        ? "label_estimated"
        : "label_scheduled";
  return `<span class="eta-chip ${cls}"><strong>${escapeHtml(formatEtaText(etaSeconds))}</strong> <small>${escapeHtml(t(lblKey))}</small></span>`;
}

export function busTypeBadgeHtml(busType: string): string {
  const key = (busType in BUS_TYPE_META ? busType : "unknown") as BusType;
  const meta = BUS_TYPE_META[key];
  const label = localizedBusTypeLabel(key);
  const ico =
    key === "vayu_vajra"
      ? "ic-airport-plane"
      : key === "electric"
        ? "ic-ev-bolt"
        : key === "vajra" || key === "ac_volvo"
          ? "ic-ac-snow"
          : key === "low_floor" || key === "feeder"
            ? "ic-lowfloor"
            : "ic-bus-side";
  return `<span class="type-pill" style="background:${meta.color}">${cartoonIcon(ico, 13)} ${escapeHtml(label)}</span>`;
}
