import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const read = (name) => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const scope = "https://example.test/FlashTrans/";
const urlOf = (item) => new URL(item.url || item, scope).href;

// 模拟一次全新安装。缓存键遵循 Cache API 的默认规则，包括查询串。
async function install() {
  const listeners = {};
  const stores = new Map();
  const caches = {
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
    async open(name) {
      if (!stores.has(name)) {
        const entries = new Map();
        stores.set(name, {
          async addAll(items) {
            for (const item of items) {
              const path = urlOf(item).slice(scope.length) || "index.html";
              assert.ok(existsSync(new URL("../" + path, import.meta.url)), path);
              entries.set(urlOf(item), new Response(urlOf(item)));
            }
          },
          put: async (item, response) => entries.set(urlOf(item), response),
          match: async (item) => entries.get(urlOf(item))?.clone(),
        });
      }
      return stores.get(name);
    },
    async match(item) {
      for (const store of stores.values()) {
        const hit = await store.match(item);
        if (hit) return hit;
      }
    },
  };
  await (await caches.open("other-app")).put("app.js", new Response("unrelated"));
  await caches.open("flashtrans-v5");
  await caches.open("flashtrans:https://example.test/other/:v6");
  const self = {
    location: new URL("sw.js", scope),
    registration: { scope },
    clients: { claim() {} },
    skipWaiting() {},
    addEventListener(type, callback) { listeners[type] = callback; },
  };
  const runtime = { self, caches, URL, Request, Response };
  runInNewContext(read("sw.js"), runtime, { filename: new URL("../sw.js", import.meta.url).href });
  for (const event of ["install", "activate"]) {
    const jobs = [];
    listeners[event]({ waitUntil: (job) => jobs.push(job) });
    await Promise.all(jobs);
  }
  return {
    caches,
    async request(path, { method = "GET", response, mode } = {}) {
      runtime.fetch = async (req) => {
        assert.equal(req.url, urlOf(path));
        if (!response) throw new TypeError("offline");
        return response;
      };
      let result;
      const jobs = [];
      listeners.fetch({
        request: { url: urlOf(path), method, mode },
        waitUntil: (job) => jobs.push(job),
        respondWith: (job) => { result = job; },
      });
      const reply = await result;
      await Promise.all(jobs);
      return reply;
    },
  };
}

test("首次安装后离线能加载首页和实际引用的带版本资源及图标", async () => {
  const sw = await install();
  const assets = [
    "./", "index.html",
    ...Array.from(read("index.html").matchAll(/(?:href|src)="(?!data:)([^"]+)"/g), (m) => m[1]),
    ...JSON.parse(read("manifest.json")).icons.map((icon) => icon.src),
    ...read("app.js").match(/recorder-worklet\.js[^"'`\s]*/g),
  ];
  for (const asset of new Set(assets)) {
    const response = await sw.request(asset);
    assert.equal(response?.status, 200, asset);
    assert.equal(await response.text(), urlOf(asset.split("?")[0]));
  }
});

test("只淘汰旧版 FlashTrans 缓存，离线读取也仅使用本应用缓存", async () => {
  const sw = await install();
  const names = await sw.caches.keys();
  assert.ok(names.includes("other-app"));
  assert.ok(names.includes("flashtrans:https://example.test/other/:v6"));
  assert.ok(!names.includes("flashtrans-v5"));
  assert.equal(await (await sw.request("app.js")).text(), urlOf("app.js"));
});

test("不接管 API、非 GET 或其他页面的资源", async () => {
  const sw = await install();
  assert.equal(await sw.request("./", { method: "POST" }), undefined);
  for (const path of ["https://api.example.test/FlashTrans/app.js", "asr", "api", "../app.js", "app.js?preview=1", "unrelated.png"]) {
    assert.equal(await sw.request(path), undefined, path);
  }
});

test("带其他查询参数的导航可离线回退，在线响应不会覆盖首页", async () => {
  const sw = await install();
  const mode = "navigate";
  const path = "./?from=share";
  const online = await sw.request(path, { mode, response: new Response("share") });
  assert.equal(await online.text(), "share");
  assert.equal(await (await sw.request(path, { mode })).text(), scope);
});

test("联网使用带版本的请求，成功才更新离线副本", async () => {
  const sw = await install();
  const path = "style.css?v=123";
  const ok = await sw.request(path, { response: new Response("new") });
  assert.equal(await ok.text(), "new");
  const failed = await sw.request(path, { response: new Response("error", { status: 500 }) });
  assert.equal(failed.status, 500);
  assert.equal(await (await sw.request(path)).text(), "new");
  assert.equal(await (await sw.request("style.css")).text(), "new");
});
