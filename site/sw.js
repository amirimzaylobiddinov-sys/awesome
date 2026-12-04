const cachePrefix = "ave-arckret-";
const cacheName = `${cachePrefix}v5-0-8-netlify-1`;
const scope = self.registration.scope;
const home = new URL("./", scope).href;
const assets = [
  "./", "manifest.json", "icon.svg", "icon-192.png", "icon-512.png",
  "icon-maskable-512.png", "apple-touch-icon.png", "ave-logo.png",
  "badge-1.png", "badge-2.png", "badge-3.png", "badge-4.png", "badge-5.png"
].map(path => new URL(path, scope).href);

self.addEventListener("install", event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(assets)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(key => key.startsWith(cachePrefix) && key !== cacheName).map(key => caches.delete(key))
  )).then(() => self.clients.claim()));
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    const url = new URL(request.url);
    if (url.pathname !== new URL(home).pathname && url.pathname !== new URL("index.html", scope).pathname) return;
    event.respondWith(fetch(request).catch(async () => (await caches.match(home, { cacheName })) ?? Response.error()));
  } else if (assets.includes(request.url)) {
    event.respondWith(caches.match(request, { cacheName }).then(cached => cached ?? fetch(request)));
  }
});
