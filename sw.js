/* FlashTrans Service Worker：网络优先、缓存兜底（离线可打开界面）；API 请求一律直连不缓存 */
const PREFIX = "flashtrans:" + self.registration.scope + ":";
const CACHE = PREFIX + "v6";
const ASSETS = [
  "./", "index.html", "style.css", "app.js", "manifest.json", "recorder-worklet.js",
  "icons/apple-touch-icon.png", "icons/icon-192.png", "icons/icon-512.png", "icons/icon-512-maskable.png",
].map((path) => new URL(path, self.registration.scope).href);

self.addEventListener("install", (e) => {
  e.waitUntil(
    Promise.all([
      caches.open(CACHE).then((c) =>
        c.addAll(ASSETS.map((url) => new Request(url, { cache: "reload" })))
      ),
      self.skipWaiting(),
    ])
  );
});

self.addEventListener("activate", (e) => {
  // 同源可托管多个应用。v1–v5 的旧缓存名未包含路径。
  const obsolete = (key) =>
    (key.startsWith(PREFIX) && key !== CACHE) || /^flashtrans-v[1-5]$/.test(key);
  e.waitUntil(
    Promise.all([
      caches.keys().then((keys) => Promise.all(keys.filter(obsolete).map((k) => caches.delete(k)))),
      self.clients.claim(),
    ])
  );
});

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  // 网络请求保留 ?v= 以刷新 CDN，离线键与安装时一致，只处理上方列出的静态资源。
  const url = new URL(e.request.url);
  const cacheable = !url.search || /^\?v=[\w.-]+$/.test(url.search);
  // 带其他参数的首页导航仍可离线打开，但不以其响应覆盖公共副本。
  if (!cacheable && e.request.mode !== "navigate") return;
  url.search = "";
  url.hash = "";
  const key = url.href;
  if (!ASSETS.includes(key)) return;
  // 网络优先：拿到新响应就更新缓存；网络失败时回退缓存（离线可用）
  e.respondWith(
    fetch(e.request)
      .then((resp) => {
        // 只缓存成功响应，避免把 404/500 固化进缓存
        if (cacheable && resp.status === 200 && !resp.redirected) {
          const copy = resp.clone();
          e.waitUntil(
            caches
              .open(CACHE)
              .then((c) => c.put(key, copy))
              .catch(() => {})
          );
        }
        return resp;
      })
      .catch(async () => {
        const cache = await caches.open(CACHE);
        return (await cache.match(key)) || Response.error();
      })
  );
});
