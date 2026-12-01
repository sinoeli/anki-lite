/* Service Worker: sorgt dafür, dass die App auch offline startet. */
const CACHE = "anki-lite-v3";
const SHELL = ["./", "index.html", "app.js", "style.css", "manifest.json", "icon-192.png", "icon-512.png"];
const MATHJAX = "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-svg.js";

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(SHELL);
    try { await c.add(MATHJAX); } catch { /* wird beim nächsten Online-Start nachgeholt */ }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function networkFirst(request, cacheKey) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(request, { cache: "no-store" });
    if (res.ok) cache.put(cacheKey, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(cacheKey, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok || res.type === "opaque") cache.put(request, res.clone());
  return res;
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (url.origin === location.origin) {
    if (url.pathname.endsWith("/data.json")) {
      e.respondWith(networkFirst(req, new URL("data.json", self.registration.scope).href));
    } else if (url.pathname.includes("/m/")) {
      e.respondWith(cacheFirst(req));                  // verschlüsselte Bilder ändern sich praktisch nie
    } else {
      const key = req.mode === "navigate" ? new URL("index.html", self.registration.scope).href : url.href;
      e.respondWith(networkFirst(req, key));           // App-Dateien: immer aktuell, offline aus dem Cache
    }
  } else if (url.hostname === "cdn.jsdelivr.net") {
    e.respondWith(cacheFirst(req));                    // MathJax für Formeln
  }
});
