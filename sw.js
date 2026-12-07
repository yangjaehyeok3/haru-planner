// 오프라인에서도 앱 화면이 열리도록 기본 파일을 캐시합니다. API 요청은 캐시하지 않아요.
const CACHE = "2morrow-v15";
const ASSETS = ["./", "./index.html", "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png", "./icons/apple-touch-icon.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS))); self.skipWaiting(); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.pathname.includes("/api/") || url.origin !== location.origin) return;
  // 네트워크 우선, 실패하면 캐시
  e.respondWith(fetch(e.request).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; })
    .catch(() => caches.match(e.request).then(m => m || caches.match("./"))));
});

// 앱이 닫혀 있어도 서버가 보낸 알림을 표시
self.addEventListener("push", e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = { title: "2-morrow", body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || "2-morrow", {
    body: d.body || "", tag: d.tag || undefined, renotify: !!d.tag,
    icon: "./icons/icon-192.png", badge: "./icons/icon-192.png", data: { url: "./" }
  }));
});
// 알림을 누르면 앱을 열거나 이미 열린 창으로 이동
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    for (const c of list) if ("focus" in c) return c.focus();
    return self.clients.openWindow(e.notification.data?.url || "./");
  }));
});
