const cacheName = "netvantage-shell-v4";
const shellFiles = [
  "/",
  "/manifest.webmanifest",
  "/pwa-icon-192.png",
  "/pwa-icon-512.png",
];

globalThis.addEventListener("install", (event) => {
  event.waitUntil(globalThis.caches.open(cacheName).then((cache) => cache.addAll(shellFiles)));
  void globalThis.skipWaiting();
});

globalThis.addEventListener("activate", (event) => {
  event.waitUntil(
    globalThis.caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== cacheName).map((key) => globalThis.caches.delete(key))))
      .then(() => globalThis.clients.claim()),
  );
});

globalThis.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET" || event.request.mode !== "navigate") return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const cachedResponse = response.clone();
          event.waitUntil(
            globalThis.caches.open(cacheName)
              .then((cache) => cache.put("/", cachedResponse))
              .catch((error) => console.warn("Could not cache the app shell for offline use.", error)),
          );
        }
        return response;
      })
      .catch(() => globalThis.caches.match("/")),
  );
});