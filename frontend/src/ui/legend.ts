import { localizedBusTypeLabel, t } from "../i18n";
import { BUS_TYPE_META, type BusType } from "../types/bus";
import { busTypeBadgeHtml, cartoonIcon } from "./helpers";

const DISPLAY_ORDER: BusType[] = [
  "ordinary",
  "vajra",
  "vayu_vajra",
  "ac_volvo",
  "electric",
  "feeder",
  "low_floor",
  "old_non_lowfloor",
  "unknown",
];

export function initLegend(): { rerender: () => void } {
  const btn = document.getElementById("legend-btn") as HTMLButtonElement;
  const panel = document.getElementById("legend-panel") as HTMLElement;

  function rerender(): void {
    btn.innerHTML = `${cartoonIcon("ic-bus-side", 15)} <span>${t("types_btn")}</span>`;
    panel.innerHTML = "";

    const title = document.createElement("div");
    title.className = "legend-title";
    title.textContent = t("bus_types_title");
    panel.appendChild(title);

    const list = document.createElement("ul");
    list.className = "legend-list";
    for (const key of DISPLAY_ORDER) {
      const li = document.createElement("li");
      li.className = "legend-item";
      li.innerHTML = busTypeBadgeHtml(key);
      li.setAttribute("aria-label", `${BUS_TYPE_META[key].label}: ${localizedBusTypeLabel(key)}`);
      list.appendChild(li);
    }
    panel.appendChild(list);
  }

  rerender();

  btn.addEventListener("click", () => {
    const nextHidden = !panel.classList.contains("hidden");
    panel.classList.toggle("hidden", nextHidden);
    btn.setAttribute("aria-expanded", String(!nextHidden));
  });

  return { rerender };
}
