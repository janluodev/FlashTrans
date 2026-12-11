import test from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/worker.js";

const env = {
  DEEPSEEK_API_KEY: "test-key",
  DOUBAO_API_KEY: "test-key",
  PROMPT_ZH2EN: "zh2en",
  PROMPT_EN2ZH: "en2zh",
};

function request(body, headers, method = "POST", path = "/") {
  return new Request("https://api.example.test" + path, { method, body, headers });
}

function post(text, headers, bindings = env) {
  return worker.fetch(request(JSON.stringify({ text }), headers), bindings);
}

function sse() {
  return new Response("data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
}

test("本地和线上跨域预检、无 Origin 调用及中英翻译方向", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async () => sse());
  for (const origin of ["http://localhost:8000", "http://127.0.0.1:8000", "https://flashtrans.xyz"]) {
    const res = await worker.fetch(request(null, { origin }, "OPTIONS"), env);
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), origin);
  }
  assert.equal((await post("hello", { origin: "https://example.test" })).status, 403);
  assert.equal((await worker.fetch(request(null, {}, "GET"), env)).status, 405);
  assert.equal(upstream.mock.callCount(), 0);
  for (const [text, dir] of [["hello", "en2zh"], ["再见", "zh2en"], ["你好啊abcdefg", "en2zh"]]) {
    const res = await post(text);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control"), /no-store/);
    assert.equal(await res.text(), "data: [DONE]\n\n");
    const [, init] = upstream.mock.calls.at(-1).arguments;
    const body = JSON.parse(init.body);
    assert.equal(body.messages[0].content, dir);
    assert.equal(body.messages[1].content, "<source_text>\n" + text + "\n</source_text>");
    assert.equal(body.model, "deepseek-flash");
    assert.deepEqual(body.thinking, { type: "disabled" });
    assert.equal(body.stream, true);
  }
});

test("当前 Pages 站点可用，旧域名不能调用翻译或发起语音识别", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async () => sse());
  const old = "https://swyu22.github.io";
  const current = "https://janluodev.github.io";
  for (const origin of [current, "https://flashtrans.xyz", "https://www.flashtrans.xyz"]) {
    const preflight = await worker.fetch(request(null, { origin }, "OPTIONS"), env);
    assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), origin);
    const res = await post("hello", { origin, "cf-connecting-ip": "192.0.2.50" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), origin);
  }
  const blocked = await post("hello", { origin: old });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get("Access-Control-Allow-Origin"), null);
  const socket = request(null, { origin: old, upgrade: "websocket" }, "GET", "/asr");
  assert.equal((await worker.fetch(socket, env)).status, 403);
  assert.equal(upstream.mock.callCount(), 3);
});

test("未知路径返回 404，不调用上游或占用翻译配额，根路径允许查询参数", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async () => sse());
  const headers = { origin: "https://flashtrans.xyz", "cf-connecting-ip": "192.0.2.3" };
  const send = path => worker.fetch(request('{"text":"hello"}', headers, "POST", path), env);
  const missing = await send("/missing");
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("Access-Control-Allow-Origin"), headers.origin);
  assert.equal(missing.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await missing.json(), { error: "Not found" });
  assert.equal((await worker.fetch(request(null, headers, "OPTIONS", "/missing"), env)).status, 404);
  assert.equal(upstream.mock.callCount(), 0);
  // 同一分钟内仍有完整的 20 次翻译额度。
  for (let n = 0; n < 20; n++) assert.equal((await send("/?v=1")).status, 200);
  assert.equal(upstream.mock.callCount(), 20);
});

test("拦截错误格式、超大请求和缺失配置，截断时保留完整码点", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async () => sse());
  for (const raw of ["{", "null", "{}", '{"text":12}', '{"text":" "}', new Uint8Array([255])]) {
    assert.equal((await worker.fetch(request(raw), env)).status, 400);
  }
  assert.equal((await post("hello", { "content-length": "65537" })).status, 413);
  assert.equal((await post("我".repeat(22000))).status, 413);
  assert.equal((await post("hello", {}, { ...env, PROMPT_EN2ZH: "" })).status, 503);
  assert.equal(upstream.mock.callCount(), 0);
  const prefix = "a".repeat(7999);
  await post(prefix + "🌐");
  const body = JSON.parse(upstream.mock.calls[0].arguments[1].body);
  assert.equal(body.messages[1].content, "<source_text>\n" + prefix + "\n</source_text>");
});

test("上游异常或非 SSE 成功响应不会被包装成正常译文", async (t) => {
  t.mock.method(console, "error", () => {});
  let response;
  const upstream = t.mock.method(globalThis, "fetch", async () => response);
  upstream.mock.mockImplementationOnce(async () => { throw Error("offline"); });
  assert.equal((await post("hello")).status, 502);
  for (const [status, expected] of [[429, 429], [401, 502], [402, 502], [500, 502], [200, 502]]) {
    response = new Response("upstream details", { status });
    const res = await post("hello", { "cf-connecting-ip": "192.0.2.1" });
    assert.equal(res.status, expected);
    assert.doesNotMatch(await res.text(), /upstream details/);
    assert.ok(response.bodyUsed);
  }
});

test("同一 IP 每分钟 20 次，跨分钟与跨日按时重置", async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  t.mock.method(globalThis, "fetch", async () => sse());
  const send = () => post("hello", { "cf-connecting-ip": "192.0.2.2" });
  for (let min = 0; min < 10; min++) {
    for (let n = 0; n < 20; n++) assert.equal((await send()).status, 200);
    assert.equal((await send()).status, 429);
    t.mock.timers.tick(60_000);
  }
  assert.equal((await send()).status, 429);
  t.mock.timers.setTime(start + 86_400_000);
  assert.equal((await send()).status, 200);
});

// Node 的 Response 不支持 101。只替换握手响应，其他请求沿用原生 Fetch API。
class Socket extends EventTarget {
  sent = [];
  binaryType = "blob";
  accept() {}
  close() { this.closed = true; }
  send(value) { this.sent.push(value); }
  receive(value) {
    const data = typeof value === "string" || this.binaryType === "arraybuffer" ? value : new Blob([value]);
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

function setupAsr(t) {
  const RealResponse = globalThis.Response;
  globalThis.Response = class extends RealResponse {
    constructor(body, init) {
      if (init.status === 101) return init;
      super(body, init);
    }
  };
  let server, volcano;
  globalThis.WebSocketPair = class {
    constructor() { return [new Socket(), server = new Socket()]; }
  };
  t.after(() => {
    globalThis.Response = RealResponse;
    delete globalThis.WebSocketPair;
  });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const upstream = t.mock.method(globalThis, "fetch", async () => {
    volcano = new Socket();
    return { webSocket: volcano };
  });
  const ip = crypto.randomUUID();
  const connect = (options = {}) => worker.fetch(request(null, {
    "cf-connecting-ip": ip, upgrade: "websocket", ...options,
  }, "GET", "/asr"), env);
  return { connect, upstream, get server() { return server; }, get volcano() { return volcano; } };
}

function resultPacket(json, flags = 3) {
  const bytes = new TextEncoder().encode(json);
  const header = flags & 1 ? 12 : 8;
  const frame = new Uint8Array(header + bytes.length);
  frame.set([0x11, 0x90 | flags, 0x10, 0]);
  new DataView(frame.buffer).setUint32(header - 4, bytes.length);
  frame.set(bytes, header);
  return frame.buffer;
}

test("语音握手校验来源、限制并发，音频先于 stop，末包之后不再发音频", async (t) => {
  const session = setupAsr(t);
  const { connect } = session;
  assert.equal((await worker.fetch(request(null, {}, "POST", "/asr"), env)).status, 405);
  assert.equal((await worker.fetch(request(null, { upgrade: "websocket" }, "GET", "/asr"), {})).status, 503);
  assert.equal((await connect({ origin: "https://example.test" })).status, 403);
  assert.equal((await connect({ upgrade: "other" })).status, 426);
  const pending = connect();
  assert.equal((await connect()).status, 429);
  assert.equal((await pending).status, 101);
  const { server, volcano } = session;
  server.receive(new ArrayBuffer(6400));
  server.receive(new ArrayBuffer(2));
  server.receive('{"type":"stop"}');
  server.receive('{"type":"stop"}');
  server.receive(new ArrayBuffer(2));
  await new Promise(setImmediate);
  assert.deepEqual(volcano.sent.map((v) => new Uint8Array(v)[1]), [0x10, 0x20, 0x20, 0x22]);
  volcano.receive(resultPacket('{"result":{"text":"test"}}', 1));
  volcano.receive(resultPacket('{"result":{"text":"tested"}}'));
  volcano.dispatchEvent(new Event("close"));
  await new Promise(setImmediate);
  assert.deepEqual(server.sent.map((msg) => JSON.parse(msg).text), ["test", "tested"]);
  assert.equal(JSON.parse(server.sent.at(-1)).final, true);
  assert.ok(server.closed && volcano.closed);
  assert.equal((await connect()).status, 101);
  session.server.dispatchEvent(new Event("close"));
});

test("语音异常首包、错误帧、非法 PCM 都会释放会话并通知客户端", async (t) => {
  const session = setupAsr(t);
  const { connect, upstream } = session;
  const denied = new Response("upstream details", { status: 403 });
  upstream.mock.mockImplementationOnce(async () => denied);
  assert.equal((await connect()).status, 502);
  assert.ok(denied.bodyUsed);
  const badSocket = new Socket();
  badSocket.accept = () => { throw Error("upstream closed"); };
  upstream.mock.mockImplementationOnce(async () => ({ webSocket: badSocket }));
  assert.equal((await connect()).status, 502);
  const serviceError = resultPacket("upstream details");
  new Uint8Array(serviceError)[1] = 0xf0;
  for (const [side, data] of [
    ["server", new ArrayBuffer(1)], ["server", new ArrayBuffer(6402)],
    ["volcano", resultPacket("{")], ["volcano", new ArrayBuffer(3)],
    ["volcano", serviceError],
  ]) {
    assert.equal((await connect()).status, 101);
    session[side].receive(data);
    await new Promise(setImmediate);
    assert.ok(JSON.parse(session.server.sent.at(-1)).error);
    assert.doesNotMatch(session.server.sent.at(-1), /upstream details/);
    assert.ok(session.server.closed);
  }
  for (const data of [new ArrayBuffer(2), '{"type":"stop"}']) {
    assert.equal((await connect()).status, 101);
    session.volcano.send = () => { throw Error("closed"); };
    session.server.receive(data);
    assert.ok(session.server.closed);
  }
});

test("语音 60 秒触顶与收尾超时不会留下占用", async (t) => {
  const session = setupAsr(t);
  assert.equal((await session.connect()).status, 101);
  t.mock.timers.tick(60_000);
  await new Promise(setImmediate);
  assert.equal(JSON.parse(session.server.sent.at(-1)).type, "timeout");
  t.mock.timers.tick(5_000);
  assert.match(JSON.parse(session.server.sent.at(-1)).error, /超时/);
  assert.ok(session.server.closed);
  assert.equal((await session.connect()).status, 101);
  session.server.dispatchEvent(new Event("close"));
});

test("连接上游超时会取消请求并允许后续语音重试", async (t) => {
  const { connect, upstream } = setupAsr(t);
  upstream.mock.mockImplementationOnce((url, { signal }) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const pending = connect();
  t.mock.timers.tick(10_000);
  assert.equal((await pending).status, 502);
  assert.equal((await connect()).status, 101);
});

test("中断会话的占位会过期，迟到的 close 不会释放后续会话", async (t) => {
  const session = setupAsr(t);
  assert.equal((await session.connect()).status, 101);
  const oldServer = session.server;
  t.mock.timers.setTime(Date.now() + 75_000); // 模拟运行时中断，未触发定时器
  assert.equal((await session.connect()).status, 101);
  oldServer.dispatchEvent(new Event("close"));
  assert.equal((await session.connect()).status, 429);
});

test("累计 PCM 时长受限，达到每日额度后到下一周期才能重新建立会话", async (t) => {
  const session = setupAsr(t);
  for (let i = 0; i < 29; i++) {
    assert.equal((await session.connect()).status, 101);
    t.mock.timers.tick(60_000);
    session.volcano.receive(resultPacket("{}", 2));
  }
  assert.equal((await session.connect()).status, 101);
  for (let i = 0; i < 301; i++) session.server.receive(new ArrayBuffer(6400));
  assert.equal(session.volcano.sent.length, 302); // 首包、300 个 200ms 音频包和末包
  assert.equal(JSON.parse(session.server.sent.at(-1)).type, "timeout");
  session.volcano.receive(resultPacket("{}", 2));
  assert.equal((await session.connect()).status, 429);
  t.mock.timers.tick(86_400_000);
  assert.equal((await session.connect()).status, 101);
});
