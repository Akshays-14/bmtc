export const SW_RELOADED_VER_KEY = "bmtc_sw_reloaded_ver";

/** Returns true only when an unacknowledged waiting SW exists and the page is already controlled. */
export function shouldShowSwUpdateBanner(
  waitingVersion: string | null | undefined,
  acknowledgedVersion: string | null | undefined,
  hasController: boolean,
): boolean {
  if (!hasController) return false;
  const wv = (waitingVersion || "").trim();
  if (!wv) return false;
  return wv !== (acknowledgedVersion || "").trim();
}

export async function querySwWorkerVersion(
  worker: ServiceWorker,
  timeoutMs = 350,
): Promise<string> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v: string) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const timer = window.setTimeout(() => {
      finish(worker.scriptURL || "unknown");
    }, timeoutMs);
    try {
      const ch = new MessageChannel();
      ch.port1.onmessage = (ev) => {
        window.clearTimeout(timer);
        const ver = ev.data && typeof ev.data.version === "string" ? ev.data.version : "";
        finish(ver || worker.scriptURL || "unknown");
      };
      worker.postMessage({ type: "GET_VERSION" }, [ch.port2]);
    } catch {
      window.clearTimeout(timer);
      finish(worker.scriptURL || "unknown");
    }
  });
}

export function triggerSingleSwReload(
  waitingWorker: ServiceWorker,
  waitingVersion: string,
  reloadFn: () => void = () => window.location.reload(),
): void {
  try {
    localStorage.setItem(SW_RELOADED_VER_KEY, waitingVersion);
  } catch {
    // Ignore storage errors
  }
  waitingWorker.postMessage({ type: "SKIP_WAITING" });
  window.setTimeout(() => {
    reloadFn();
  }, 1500);
}
