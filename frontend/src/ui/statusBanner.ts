import { t } from "../i18n";

export class StatusBannerController {
  private staleEl: HTMLElement;
  private sourceEl: HTMLElement | null;
  private versionEl: HTMLElement | null;
  private pickEl: HTMLElement;
  private errorEl: HTMLElement;
  private errorTimer: number | null = null;

  private staleState: { stale: boolean; ageSeconds: number | null; paused: boolean } = {
    stale: false,
    ageSeconds: null,
    paused: false,
  };
  private sourceState: { label: string | null; backendDown: boolean; isFallback: boolean } = {
    label: null,
    backendDown: false,
    isFallback: false,
  };
  private versionWarning: string | null = null;

  constructor() {
    this.staleEl = document.getElementById("stale-banner") as HTMLElement;
    this.sourceEl = document.getElementById("source-banner");
    this.versionEl = document.getElementById("version-banner");
    this.pickEl = document.getElementById("pick-banner") as HTMLElement;
    this.errorEl = document.getElementById("error-banner") as HTMLElement;
    if (this.sourceEl) this.sourceEl.classList.add("hidden");
    if (this.versionEl) this.versionEl.classList.add("hidden");
  }

  private renderUnifiedStatusBanner(): void {
    // Keep at most ONE compact status pill visible on the map.
    if (this.sourceEl) this.sourceEl.classList.add("hidden");
    if (this.versionEl) this.versionEl.classList.add("hidden");

    const { stale, ageSeconds, paused } = this.staleState;
    let text = "";
    let warn = true;

    if (paused || (stale && ageSeconds !== null && ageSeconds > 180)) {
      text = t("live_paused");
      warn = true;
    } else if (stale) {
      text =
        ageSeconds === null
          ? t("live_unavailable")
          : t("live_delayed", { s: Math.round(ageSeconds) });
      warn = true;
    } else if (this.versionWarning) {
      text = this.versionWarning;
      warn = true;
    } else if (this.sourceState.backendDown && this.sourceState.label) {
      text = this.sourceState.label;
      warn = false;
    }

    if (!text) {
      this.staleEl.textContent = "";
      this.staleEl.classList.add("hidden");
      return;
    }
    this.staleEl.textContent = text;
    this.staleEl.classList.toggle("banner-warn", warn);
    this.staleEl.classList.toggle("banner-info", !warn);
    this.staleEl.classList.remove("hidden");
  }

  setSourceBanner(
    label: string | null,
    backendDown: boolean,
    isFallback: boolean
  ): void {
    this.sourceState = { label, backendDown, isFallback };
    this.renderUnifiedStatusBanner();
  }

  setVersionWarning(message: string | null): void {
    this.versionWarning = message;
    this.renderUnifiedStatusBanner();
  }

  setStale(stale: boolean, ageSeconds: number | null, paused = false): void {
    this.staleState = { stale, ageSeconds, paused };
    this.renderUnifiedStatusBanner();
  }

  setPickHint(message: string | null): void {
    if (!message) {
      this.pickEl.classList.add("hidden");
      this.pickEl.textContent = "";
      return;
    }
    this.pickEl.textContent = message;
    this.pickEl.classList.remove("hidden");
  }

  showError(message: string, autoHideMs = 6000): void {
    this.errorEl.textContent = message;
    this.errorEl.classList.remove("hidden");
    if (this.errorTimer !== null) {
      window.clearTimeout(this.errorTimer);
    }
    if (autoHideMs > 0) {
      this.errorTimer = window.setTimeout(() => {
        this.clearError();
      }, autoHideMs);
    }
  }

  clearError(): void {
    this.errorEl.classList.add("hidden");
    this.errorEl.textContent = "";
  }
}
