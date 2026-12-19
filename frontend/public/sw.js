const SW_VERSION = "__BUILD_HASH__";
const CACHE_PREFIX = "bmtc-live-";
const SHELL_CACHE = `${CACHE_PREFIX}shell-${SW_VERSION}`;
const MODELS_CACHE = `${CACHE_PREFIX}models-${SW_VERSION}`;
const STATIC_API_CACHE = `${CACHE_PREFIX}static-api-${SW_VERSION}`;
const LIVE_API_CACHE = `${CACHE_PREFIX}live-api-${SW_VERSION}`;
const SEARCH_CACHE = `${CACHE_PREFIX}search-${SW_VERSION}`;

const APP_SHELL = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icon-192.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(APP_SHELL))
      .catch(() => undefined)
  );
});

self.addEventListener("activate", (event) => {
  const keep = new Set([SHELL_CACHE, MODELS_CACHE, STATIC_API_CACHE, LIVE_API_CACHE, SEARCH_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith(CACHE_PREFIX) && !keep.has(k))
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (!event.data) return;
  if (event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  } else if (event.data.type === "GET_VERSION" && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: SW_VERSION });
  }
});

function isNetworkFirstApi(pathname) {
  if (
    pathname.startsWith("/api/live") ||
    pathname.startsWith("/api/meta") ||
    pathname === "/api/stats" ||
    pathname === "/api/health" ||
    pathname === "/api/version" ||
    pathname.startsWith("/api/bus/")
  ) {
    return true;
  }
  if (/^\/api\/stop\/[^/]+\/arrivals/.test(pathname)) return true;
  if (/^\/api\/route\/[^/]+\/live/.test(pathname)) return true;
  return false;
}

function isStaticApi(pathname) {
  return (
    pathname === "/api/stops" ||
    pathname.startsWith("/api/routes") ||
    pathname.startsWith("/api/route/") ||
    pathname.startsWith("/api/timetable") ||
    pathname.startsWith("/api/fare")
  );
}

async function networkFirstWithTimeout(request, cacheName, timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(request, { signal: controller.signal });
    clearTimeout(timer);
    if (resp && resp.ok) {
      const cache = await caches.open(cacheName);
      cache.put(request, resp.clone()).catch(() => undefined);
    }
    return resp;
  } catch (err) {
    clearTimeout(timer);
    const cached = await caches.match(request);
    if (cached) return cached;
    return new Response(
      JSON.stringify({ detail: "Offline or timed out" }),
      {
        status: 503,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  const networkPromise = fetch(request)
    .then((resp) => {
      if (resp && resp.ok) {
        cache.put(request, resp.clone()).catch(() => undefined);
      }
      return resp;
    })
    .catch(() => null);

  if (cached) return cached;
  const fresh = await networkPromise;
  if (fresh) return fresh;
  return new Response("", { status: 504 });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept Vite dev assets
  if (
    url.pathname.startsWith("/src/") ||
    url.pathname.startsWith("/@") ||
    url.pathname.startsWith("/node_modules/") ||
    url.pathname.includes("?t=")
  ) {
    return;
  }

  // Dynamic / live endpoints: network-first with 10s timeout (accommodates serverless cold polls) & cache fallback
  if (isNetworkFirstApi(url.pathname)) {
    event.respondWith(networkFirstWithTimeout(request, LIVE_API_CACHE, 10000));
    return;
  }

  // Static GTFS endpoints (stops, routes, route details, timetable, fares)
  if (isStaticApi(url.pathname)) {
    event.respondWith(staleWhileRevalidate(request, STATIC_API_CACHE));
    return;
  }

  // Search/plan endpoints: network-first (short timeout) with search cache fallback
  if (
    url.pathname.startsWith("/api/search") ||
    url.pathname.startsWith("/api/plan") ||
    url.pathname.startsWith("/api/nearby")
  ) {
    event.respondWith(networkFirstWithTimeout(request, SEARCH_CACHE, 8000));
    return;
  }

  // App shell navigations: network-first so updates take effect cleanly
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((resp) => {
          if (resp && resp.ok) {
            caches
              .open(SHELL_CACHE)
              .then((c) => c.put(request, resp.clone()))
              .catch(() => undefined);
          }
          return resp;
        })
        .catch(() => caches.match("/index.html"))
    );
    return;
  }

  // Lazy-loaded 3D GLB models, self-hosted Draco decoders, and prebuilt /data artifacts
  if (
    url.pathname.startsWith("/assets/models/") ||
    url.pathname.startsWith("/assets/draco/") ||
    url.pathname.startsWith("/assets/fonts/") ||
    url.pathname.startsWith("/assets/icons/")
  ) {
    event.respondWith(staleWhileRevalidate(request, MODELS_CACHE));
    return;
  }

  if (url.pathname.startsWith("/data/")) {
    event.respondWith(staleWhileRevalidate(request, STATIC_API_CACHE));
    return;
  }

  // Built static assets (/assets/* with Vite hashes) & icons
  event.respondWith(staleWhileRevalidate(request, SHELL_CACHE));
});
