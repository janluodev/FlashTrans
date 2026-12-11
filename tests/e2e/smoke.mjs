import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const engine = process.argv[2] ?? "chromium";
assert.ok(["chromium", "webkit"].includes(engine), "请指定 chromium 或 webkit");
// 这种 macOS 受限会话会在应用注册阶段终止 WebKit/Chromium，甚至触发系统崩溃弹窗。
if (process.platform === "darwin" && process.env.CODEX_SANDBOX_NETWORK_DISABLED === "1") {
  console.error(`当前为受限的 macOS Codex 会话，未启动 ${engine}。请在普通终端或 CI 运行此浏览器测试。\n` +
    "本地逻辑测试可在仓库根目录运行 node --test tests/*.test.mjs");
  process.exit(2);
}
// 即使未安装 Playwright 或未传递会话 ID，受限会话也能在加载浏览器驱动前退出。
const { chromium, webkit } = await import("playwright");
const mobile = engine === "webkit";
const browser = await (mobile ? webkit : chromium).launch().catch(error => {
  if (/Executable doesn't exist/.test(error.message)) {
    console.error(`浏览器缺失。请在项目根目录运行 npm run browsers -- ${engine}`);
  } else if (/Permission denied|EPERM|Operation not permitted|bootstrap_check_in/i.test(error.message)) {
    console.error("系统拒绝启动浏览器。请在允许启动浏览器进程的终端或 CI 中运行测试。");
  }
  throw error;
});

try {
  const page = await browser.newPage({
    serviceWorkers: "block", isMobile: mobile, hasTouch: mobile,
    viewport: mobile ? { width: 375, height: 812 } : { width: 1280, height: 720 },
  });
  page.setDefaultTimeout(5000);
  const errors = [], sockets = [];
  page.on("pageerror", err => errors.push(err.message));
  await page.routeWebSocket("**/*", ws => {
    sockets.push(ws.url());
    return ws.close();
  });

  // 只提供本地静态资源，不监听端口，不连接生产服务。
  const site = "https://flashtrans.test";
  const assets = ["/index.html", "/app.js", "/style.css", "/manifest.json", "/recorder-worklet.js"];
  await page.route("**/*", route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== site || !assets.includes(pathname)) return route.abort();
    return route.fulfill({ path: fileURLToPath(new URL("../.." + pathname, import.meta.url)) });
  });

  // 由测试显式发送末帧，避免依赖网络或定时器来观察中间结果。
  await page.addInitScript(() => {
    window.sent = [];
    window.micRequests = 0;
    Object.defineProperty(navigator, "mediaDevices", {
      value: { async getUserMedia() {
        window.micRequests++;
        throw new DOMException("模拟拒绝权限", "NotAllowedError");
      } },
    });
    window.fetch = async (url, options) => {
      if (options?.method !== "POST") throw new Error("非预期请求 " + url);
      const { text } = JSON.parse(options.body);
      window.sent.push(text);
      const encode = s => new TextEncoder().encode(s);
      const delta = content => "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n";
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encode(delta(window.sent.length === 1 ? "Hello" : text)));
          window.finishStream = () => {
            controller.enqueue(encode(delta("!") + "data: [DONE]\n\n"));
            controller.close();
          };
        },
        cancel() { window.finishStream = () => {}; },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    };
  });
  await page.goto(site + "/index.html");
  const input = page.locator("#input");
  const button = page.locator("#btnTranslate");
  await input.fill("你好");
  assert.equal(await page.locator("#directionTag").textContent(), "中 → 英");
  if (mobile) await button.tap();
  else await button.click();
  await page.waitForFunction(() => document.querySelector("#output").textContent === "Hello");
  assert.equal(await button.isDisabled(), true);
  await page.evaluate(() => window.finishStream());
  await page.waitForFunction(() => !document.querySelector("#btnTranslate").disabled);
  assert.equal(await page.locator("#output").textContent(), "Hello!");
  assert.deepEqual(sockets, [], "短按不应启动语音连接");
  assert.equal(await page.evaluate(() => window.micRequests), 0, "短按不应请求麦克风");

  const longText = "a".repeat(4000);
  await input.fill(longText);
  assert.equal(await page.locator("#directionTag").textContent(), "EN → 中");
  await input.press("Control+Enter");
  await page.waitForFunction(text => document.querySelector("#output").textContent === text, longText);
  assert.deepEqual(await page.evaluate(() => window.sent), ["你好", longText]);
  assert.ok(await page.evaluate(() =>
    [document.documentElement, document.querySelector("#output")].every(el => el.scrollWidth <= el.clientWidth)
  ), "长文本出现横向溢出");
  await page.locator("#btnClear").click();
  await page.evaluate(() => window.finishStream());
  assert.equal(await input.inputValue(), "");
  assert.equal(await button.isEnabled(), true);
  await page.locator("#output .placeholder").waitFor();
  assert.deepEqual(errors, []);
  console.log(engine + " 通过短按、流式翻译、快捷键、长文本和清空检查");
} finally {
  await browser.close();
}
