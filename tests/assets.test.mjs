import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { createApp } from "./browser.mjs";

const read = name => readFileSync(new URL("../" + name, import.meta.url));

test("安装清单和 Apple 图标与 PNG 文件实际尺寸相符", () => {
  const { icons } = JSON.parse(read("manifest.json"));
  for (const { src, sizes } of [...icons, { src: "icons/apple-touch-icon.png", sizes: "180x180" }]) {
    const png = read(src);
    assert.equal(png.toString("hex", 0, 8), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16) + "x" + png.readUInt32BE(20), sizes);
  }
});

test("录音 worklet 忽略空帧，只传送第一声道副本，源缓冲区仍可复用", () => {
  const messages = [];
  let Recorder;
  runInNewContext(read("recorder-worklet.js").toString(), {
    AudioWorkletProcessor: class {
      port = { postMessage(value, transfer) { messages.push(structuredClone(value, { transfer })); } };
    },
    registerProcessor(name, processor) {
      assert.equal(name, "recorder");
      Recorder = processor;
    },
  }, { filename: new URL("../recorder-worklet.js", import.meta.url).href });
  const recorder = new Recorder();
  const samples = new Float32Array([0.5, -0.5]);
  assert.equal(recorder.process([]), true);
  assert.equal(recorder.process([[samples, new Float32Array(2)]]), true);
  samples.fill(0);
  assert.equal(messages.length, 1);
  assert.deepEqual([...messages[0]], [0.5, -0.5]);
});

test("开发页面只连接本地 Worker，正式页面使用 HTTPS 和 WSS", async () => {
  for (const [page, api] of [
    ["http://localhost:8000", "http://127.0.0.1:8787/"],
    ["http://127.0.0.1:8000", "http://127.0.0.1:8787/"],
    ["https://flashtrans.xyz/", "https://api.flashtrans.xyz/"],
  ]) {
    let target;
    const app = createApp({
      location: new URL(page),
      fetch: async url => { target = url; return new Response("data: [DONE]\n"); },
    });
    app.elements.input.value = "hello";
    app.document.emit("keydown", { key: "Enter", metaKey: true });
    await app.tick();
    assert.equal(target, api);
    assert.equal(runInNewContext("ASR_URL", app.context), api.replace(/^http/, "ws") + "asr");
  }
});

test("安全上下文注册页面缓存，拒绝注册不影响翻译", async () => {
  const registrations = [];
  const navigator = { serviceWorker: {
    async register(script) { registrations.push(script); throw Error("disabled"); },
  } };
  createApp({ isSecureContext: false, navigator });
  assert.deepEqual(registrations, []);
  const app = createApp({ isSecureContext: true, navigator });
  app.elements.input.value = "hello";
  app.elements.btnTranslate.emit("click", { detail: 0 });
  await app.tick();
  assert.deepEqual(registrations, ["sw.js"]);
  assert.equal(app.elements.output.textContent, "OK");
});
