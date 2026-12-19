import { t } from "../i18n";

export class StatusBannerController {
  private staleEl: HTMLElement;
  private sourceEl: HTMLElement | null;
  private versionEl: HTMLElement | null;
  private pickEl: HTMLElement;
  private errorEl: HTMLElement;
  private errorTimer: number | null = null;

  constructor() {
    this.staleEl = document.getElementById("stale-banner") as HTMLElement;
    this.sourceEl = document.getElementById("source-banner");
    this.versionEl = document.getElementById("version-banner");
    this.pickEl = document.getElementById("pick-banner") as HTMLElement;
    this.errorEl = document.getElementById("error-banner") as HTMLElement;
  }

  setSourceBanner(
    label: string | null,
    backendDown: boolean,
    isFallback: boolean
  ): void {
    if (!this.sourceEl) return;
    if (!label || (!backendDown && !isFallback)) {
      this.sourceEl.textContent = "";
      this.sourceEl.classList.add("hidden");
      this.sourceEl.classList.remove("banner-warn");
      this.sourceEl.classList.add("banner-info");
      return;
    }
    const prefix = backendDown
      ? "Backend unreachable — "
      : "Live source: ";
    this.sourceEl.textContent = `${prefix}${label}`;
    this.sourceEl.classList.remove("hidden");
    this.sourceEl.classList.toggle("banner-warn", backendDown);
    this.sourceEl.classList.toggle("banner-info", !backendDown);
  }

  setVersionWarning(message: string | null): void {
    if (!this.versionEl) return;
    if (!message) {
      this.versionEl.textContent = "";
      this.versionEl.classList.add("hidden");
      return;
    }
    this.versionEl.textContent = message;
    this.versionEl.classList.remove("hidden");
  }

  setStale(stale: boolean, ageSeconds: number | null): void {
    if (!stale) {
      this.staleEl.classList.add("hidden");
      this.staleEl.textContent = "";
      return;
    }
    if (ageSeconds === null) {
      this.staleEl.textContent = t("live_unavailable");
    } else {
      this.staleEl.textContent = t("live_delayed", {
        s: Math.round(ageSeconds),
      });
    }
    this.staleEl.classList.remove("hidden");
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
