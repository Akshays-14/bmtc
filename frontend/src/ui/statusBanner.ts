import { t } from "../i18n";

export class StatusBannerController {
  private staleEl: HTMLElement;
  private pickEl: HTMLElement;
  private errorEl: HTMLElement;
  private errorTimer: number | null = null;

  constructor() {
    this.staleEl = document.getElementById("stale-banner") as HTMLElement;
    this.pickEl = document.getElementById("pick-banner") as HTMLElement;
    this.errorEl = document.getElementById("error-banner") as HTMLElement;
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
