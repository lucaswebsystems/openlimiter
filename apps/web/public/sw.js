/**
 * The service worker for the OpenLimiter application shell.
 *
 * It exists for one reason: so the page at /app opens on a phone that has no
 * signal, and opens instantly the second time. It caches the shell, the build
 * assets that shell actually loads, and the icons, and it touches nothing else
 * on this origin. The marketing pages and the documentation are never cached
 * and never intercepted, so a deploy changes them the instant it lands.
 *
 * Three rules keep it from ever serving something out of date.
 *
 *   1. The cache name carries a version. On activate, every cache whose name
 *      is not the current one is deleted, so an old shell cannot survive a
 *      deploy.
 *   2. A page request goes to the network first and only falls back to the
 *      cache when the network fails. Fresh HTML always wins when it can be
 *      had, which is what stops a stale application shell after a deploy.
 *   3. Everything under /_next/static carries a content hash in its own name,
 *      so a file at one of those URLs can never change. Those are the only
 *      assets served cache first, and a deploy simply asks for different
 *      names.
 *
 * Installation requires the shell and both lazy views from this build.
 * A failed download leaves the previous worker in control.
 *
 * It performs no analytics, contacts no third party, and stores nothing but
 * responses this origin already sent.
 */

/* The registering page supplies a stable key for this deploy. */
const BUILD = new URL(self.location.href).searchParams.get("build") || "bootstrap-v6";
const VERSION = "openlimiter-app-private-v1-" + BUILD.replace(/[^a-z0-9]/giu, "").slice(0, 24);

/* The one path this worker is allowed to touch, and its assets. */
const HUB_SHELL = "/app";
const PAIR_SHELL = "/app/pair";
const LOCALES = ["en", "pt-BR", "es", "de", "ja"];
const SHELLS = LOCALES.flatMap(locale => [`/app/${locale}`, `/app/${locale}/pair`]);

async function offlineShell(pathname) {
  let choice;
  try {
    if (self.cookieStore) {
      choice = (await self.cookieStore.get("NEXT_LOCALE"))?.value;
    } else {
      const saved = await (await caches.match("/app-language", { cacheName: "openlimiter-language" }))?.json();
      if (saved?.expires > Date.now()) choice = saved.locale;
    }
  } catch { /* Storage can be disabled. */ }
  const locale = LOCALES.includes(choice) ? choice : self.navigator?.languages
    ?.map(tag => LOCALES.find(code => code.split("-")[0] === tag.toLowerCase().split("-")[0]))
    .find(Boolean) ?? "en";
  const page = pathname.startsWith(PAIR_SHELL) ? "/pair" : "";
  return caches.match(`/app/${locale}${page}`, { cacheName: VERSION });
}
const BRAND_ASSETS = [
  "/brand/openlimiter-lockup-light.svg",
  "/brand/openlimiter-lockup-dark.svg",
  "/brand/openlimiter-mark.svg",
];
const CORE_ASSETS = [
  ...BRAND_ASSETS,
  "/pair.webmanifest",
  "/icons/openlimiter-192.png",
  "/icons/openlimiter-512.png",
  "/icons/openlimiter-maskable-512.png",
  "/icons/openlimiter-monochrome-512.png",
];
/** Immutable build output. Hashed names, so cache first is always correct. */
const BUILD_PREFIX = "/_next/static/";

function ownsPath(pathname) {
  return pathname === HUB_SHELL || pathname.startsWith(HUB_SHELL + "/") ||
    pathname.startsWith(BUILD_PREFIX);
}

function publicResponse(response) {
  return response.ok && !response.redirected &&
    !/private|no-store|no-cache/iu.test(response.headers.get("cache-control") || "") &&
    !response.headers.has("set-cookie") &&
    !/(?:cookie|authorization|\*)/iu.test(response.headers.get("vary") || "");
}

async function viewAssets() {
  const response = await fetch("/app-assets.json", { credentials: "omit", cache: "no-store" });
  if (!publicResponse(response)) throw new Error("Application manifest is not public");
  const files = await response.json();
  if (!Array.isArray(files) || !files.length || files.some(file =>
    typeof file !== "string" || !/^\/_next\/static\/(?:chunks|css)\/[\w.-]+\.(?:js|css)$/u.test(file))) {
    throw new Error("Invalid application manifest");
  }
  return files;
}

async function cachePublicAsset(cache, asset) {
  const response = await fetch(asset, { credentials: "omit", cache: "no-store" });
  if (!publicResponse(response)) throw new Error("Application asset is not public");
  await cache.put(asset, response);
}

async function shellAssets(cache, shell) {
  const response = await fetch(shell, { cache: "no-store", credentials: "omit" });
  if (!publicResponse(response)) throw new Error("Application shell is not public");
  await cache.put(shell, response.clone());
  const html = await response.text();
  const found = html.match(/\/_next\/static\/[A-Za-z0-9._%\[\]\-/]+/gu);
  if (found === null) return [];
  return [...new Set(found)];
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then(async (cache) => {
        const builds = await Promise.all([viewAssets(), ...SHELLS.map((shell) => shellAssets(cache, shell))]);
        const assets = [...new Set([...CORE_ASSETS, ...builds.flat()])];
        await Promise.all(assets.map((asset) => cachePublicAsset(cache, asset)));
      })
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith("openlimiter-app-") && name !== VERSION)
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || request.headers.has("authorization") ||
      request.headers.has("cookie") || request.cache === "no-store") return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  /* Anything on another origin, or anywhere else on this one, is left alone.
     Not calling respondWith is what hands the request back to the browser. */
  if (url.origin !== self.location.origin) return;
  if (request.mode !== "navigate" && !url.search && BRAND_ASSETS.includes(url.pathname)) {
    event.respondWith(caches.match(request).then((cached) => cached ?? fetch(request, { credentials: "omit" })));
    return;
  }
  if (!ownsPath(url.pathname)) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .catch(() =>
          offlineShell(url.pathname)
            .then((cached) =>
              cached ??
              new Response(
                "<!doctype html><meta charset=utf-8><title>OpenLimiter</title>" +
                  "<p>OpenLimiter</p>",
                { headers: { "content-type": "text/html; charset=utf-8" }, status: 503 },
              ),
            ),
        ),
    );
    return;
  }

  if (url.search !== "" || !url.pathname.startsWith(BUILD_PREFIX)) return;
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached !== undefined) return cached;
      return fetch(request, { credentials: "omit" }).then((response) => {
        if (publicResponse(response) && response.type === "basic") {
          const copy = response.clone();
          caches.open(VERSION).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    }),
  );
});

// Only the signed in app can file a replacement. Closed apps compare on their next open.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(self.clients.matchAll({ type: "window" }).then((clients) => {
    for (const client of clients) client.postMessage({ type: "pushsubscriptionchange" });
  }));
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data === null ? {} : event.data.json();
  } catch {
    payload = {};
  }
  const title = typeof payload?.title === "string" ? payload.title : "OpenLimiter";
  const body = typeof payload?.body === "string" ? payload.body : "Usage notification";
  const tag = typeof payload?.tag === "string" ? payload.tag : "openlimiter";
  const url = payload?.url ?? payload?.data?.url;
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      data: { url },
      icon: "/icons/openlimiter-192.png",
      badge: "/icons/openlimiter-192.png",
    }),
  );
});

/* A push names where it leads. Only this application's own pages are followed. */
function appAddress(value) {
  try {
    const url = new URL(typeof value === "string" ? value : HUB_SHELL, self.location.origin);
    if (url.origin === self.location.origin &&
        (url.pathname === HUB_SHELL || url.pathname.startsWith(HUB_SHELL + "/"))) return url.pathname + url.search;
  } catch { /* Not an address. */ }
  return HUB_SHELL;
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = appAddress(event.notification.data?.url);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      const open = clients.find((client) => new URL(client.url).pathname === url.split("?")[0]);
      if (open === undefined) {
        await self.clients.openWindow(url);
        return;
      }
      /* The page opens the place itself, so nothing half typed in it is lost. */
      open.postMessage({ type: "notificationclick", url });
      await open.focus();
    }),
  );
});
