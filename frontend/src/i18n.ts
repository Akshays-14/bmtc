import i18nStrings from "../../shared/i18n.json";
import { BUS_TYPE_META, type BusType } from "./types/bus";

export type Lang = "en" | "kn";

type Dictionary = Record<string, string>;
const STRINGS: Record<Lang, Dictionary> = i18nStrings as Record<Lang, Dictionary>;

const LANG_KEY = "bmtc_lang";
let currentLang: Lang =
  localStorage.getItem(LANG_KEY) === "kn" ? "kn" : "en";
if (typeof document !== "undefined") {
  document.documentElement.lang = currentLang;
}

const listeners = new Set<(lang: Lang) => void>();

export function getLang(): Lang {
  return currentLang;
}

export function setLang(lang: Lang): void {
  currentLang = lang;
  localStorage.setItem(LANG_KEY, lang);
  if (typeof document !== "undefined") {
    document.documentElement.lang = lang;
  }
  listeners.forEach((fn) => fn(lang));
}

export function onLangChange(fn: (lang: Lang) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function t(key: string, vars?: Record<string, string | number>): string {
  const dict = STRINGS[currentLang] || STRINGS.en;
  let msg = dict[key] ?? STRINGS.en[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      msg = msg.replaceAll(`{${k}}`, String(v));
    }
  }
  return msg;
}

export function localizedStopName(
  en: string,
  kn?: string | null
): string {
  if (currentLang === "kn" && kn && kn.trim()) {
    return kn;
  }
  return en;
}

export function localizedBusTypeLabel(busType: BusType): string {
  const meta = BUS_TYPE_META[busType] ?? BUS_TYPE_META.unknown;
  if (currentLang === "kn" && meta.label_kn) {
    return meta.label_kn;
  }
  return meta.label;
}

export function formatEtaText(etaSeconds: number): string {
  if (etaSeconds < 60) return "< 1 min";
  const mins = Math.round(etaSeconds / 60);
  return `${mins} min`;
}
