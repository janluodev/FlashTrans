import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./browser.mjs";

const delta = content => "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\r\n\r\n";
const done = "data: [DONE]";
const sse = body => new Response(body, { headers: { "Content-Type": "text/event-stream" } });
function submit(app, text) {
  app.elements.input.value = text;
  app.elements.input.emit("input");
  app.document.emit("keydown", { key: "Enter", ctrlKey: true });
}

test("中英方向、空白、长度边界和重复快捷键", async () => {
  const app = createApp();
  const { directionTag, input, toast } = app.elements;
  submit(app, "  ");
  assert.equal(directionTag.textContent, "自动检测");
  submit(app, "中".repeat(8001));
  assert.equal(input.value.length, 8001);
  assert.match(toast.textContent, /8000/);
  assert.equal(app.requests.length, 0);
  submit(app, "中".repeat(8000));
  app.document.emit("keydown", { key: "Enter", metaKey: true });
  assert.equal(directionTag.textContent, "中 → 英");
  await app.tick();
  submit(app, "  中文字abcdefg  ");
  assert.equal(directionTag.textContent, "EN → 中");
  await app.tick();
  assert.deepEqual(app.requests.map(r => r.text), ["中".repeat(8000), "中文字abcdefg"]);
});

test("跨 UTF-8 字节的分块、心跳与无尾换行的结束标记", async () => {
  const data = new TextEncoder().encode(": keep-alive\n\n" + delta("你好") + delta("<b>！</b>") + done);
  const app = createApp({ fetch: async () => sse(new ReadableStream({
    start(ctrl) {
      for (const byte of data) ctrl.enqueue(Uint8Array.of(byte));
      ctrl.close();
    },
  })) });
  submit(app, "hello");
  await app.tick();
  assert.equal(app.elements.output.textContent, "你好<b>！</b>");
  assert.equal(app.elements.status.textContent, "");
  assert.equal(app.elements.btnTranslate.disabled, false);
});

test("清空和修改原文立即中断旧请求，迟到的数据和 finally 不影响下一次请求", async () => {
  const streams = [];
  const app = createApp({ fetch: async (url, { signal }) => sse(new ReadableStream({
    start(ctrl) {
      streams.push({ signal, send: text => ctrl.enqueue(new TextEncoder().encode(text)) });
    },
  })) });
  const { output, btnClear, btnTranslate, input } = app.elements;
  submit(app, "first");
  streams[0].send(delta("第一"));
  await app.tick();
  assert.equal(output.textContent, "第一");
  btnClear.emit("click");
  assert.equal(streams[0].signal.aborted, true);
  assert.equal(btnTranslate.disabled, false);
  submit(app, "second");
  streams[0].send(delta("旧") + done + "\n");
  streams[1].send(delta("第二"));
  await app.tick();
  assert.equal(output.textContent, "第二");
  assert.equal(btnTranslate.disabled, true);
  input.value = "third";
  input.emit("input");
  assert.equal(streams[1].signal.aborted, true);
  assert.equal(btnTranslate.disabled, false);
  assert.equal(output.textContent, "译文将在此显示");
});

test("收到 [DONE] 即结束读取，不等服务器关闭连接", async () => {
  let cancelled = false;
  const app = createApp({ fetch: async () => sse(new ReadableStream({
    start(ctrl) { ctrl.enqueue(new TextEncoder().encode(delta("完成") + done + "\n\n")); },
    cancel() { cancelled = true; },
  })) });
  submit(app, "done");
  await app.tick();
  assert.equal(app.elements.btnTranslate.disabled, false);
  assert.equal(cancelled, true);
  assert.equal(app.elements.output.textContent, "完成");
});

test("异常、损坏与截断的流保留片段并持续标注译文不完整", async () => {
  for (const tail of ["", "data: {bad}\n" + done, 'data: {"error":{"message":"internal"}}\n' + done,
    delta(42) + done, 'data: {"choices":[{"delta":"bad"}]}\n' + done,
    'data: {"choices":[{"finish_reason":"length"}]}\n' + done]) {
    const app = createApp({ fetch: async () => sse(delta("片段") + tail) });
    submit(app, "partial");
    await app.tick();
    assert.equal(app.elements.output.textContent, "片段");
    assert.match(app.elements.status.textContent, /不完整/);
    assert.doesNotMatch(app.elements.toast.textContent, /internal/);
  }
});

test("限流、空译文、超时后可以重试", async () => {
  let attempt = 0;
  const app = createApp({ fetch: async (url, { signal }) => {
    if (++attempt === 1) return Response.json({ error: "请求过于频繁" }, { status: 429 });
    if (attempt === 2) return sse(done);
    if (attempt === 3) return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    return sse(delta("恢复") + done);
  } });
  for (const expected of [/频繁/, /未收到译文/, /超时/]) {
    submit(app, "hello");
    await app.tick(attempt === 3 ? 20000 : 0);
    assert.match(app.elements.toast.textContent, expected);
    assert.equal(app.elements.btnTranslate.disabled, false);
  }
  submit(app, "hello");
  await app.tick();
  assert.equal(app.elements.output.textContent, "恢复");
});

test("粘贴与输入竞态、辅助设备点击和复制", async () => {
  const copies = [];
  let paste;
  const app = createApp({ navigator: { clipboard: {
    readText: () => new Promise(resolve => { paste = resolve; }),
    writeText: async text => { copies.push(text); },
  } } });
  const { btnPaste, btnTranslate, btnCopyInput, btnCopyOutput, input } = app.elements;
  btnPaste.emit("click");
  input.value = "手动";
  input.emit("input");
  paste("旧剪贴板");
  await app.tick();
  assert.equal(input.value, "手动");
  btnPaste.emit("click");
  paste("hello");
  await app.tick();
  btnTranslate.emit("click", { detail: 0 });
  await app.tick();
  btnCopyInput.emit("click");
  btnCopyOutput.emit("click");
  assert.deepEqual(copies, ["hello", "OK"]);
});

test("兼容独立用量统计帧与输入法组字，持续心跳不能使卡住的请求一直等待", async () => {
  const app = createApp({ fetch: async () => sse(delta(null) + delta("完整") +
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
    'data: {"choices":[],"usage":{"total_tokens":20}}\n\n' + done) });
  submit(app, "full");
  await app.tick();
  assert.equal(app.elements.output.textContent, "完整");
  assert.equal(app.elements.status.textContent, "");

  let send, aborted = false;
  const waiting = createApp({ fetch: async (_, { signal }) => sse(new ReadableStream({
    start(ctrl) {
      signal.addEventListener("abort", () => { aborted = true; ctrl.error(signal.reason); });
      send = () => ctrl.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
    },
  })) });
  waiting.elements.input.value = "正在组字";
  waiting.document.emit("keydown", { key: "Enter", metaKey: true, isComposing: true });
  assert.equal(send, undefined);
  submit(waiting, "test");
  await waiting.tick(15000);
  send();
  await waiting.tick(5000);
  assert.ok(aborted);
  assert.match(waiting.elements.toast.textContent, /超时/);
  assert.equal(waiting.elements.btnTranslate.disabled, false);
});

test("剪贴板不可用时允许手动粘贴，复制降级后移除临时控件", async () => {
  const { document, elements, tick } = createApp();
  const { input, btnCopyOutput, btnPaste, btnCopyInput, toast } = elements;
  btnCopyOutput.emit("click");
  assert.match(toast.textContent, /暂无/);
  btnPaste.emit("click");
  await tick();
  assert.match(toast.textContent, /手动粘贴/);
  input.value = "手动粘贴";
  input.emit("input");
  let temporary, selected;
  document.createElement = () => ({ style: {}, select() { selected = this.value; } });
  document.body = {
    appendChild(node) { temporary = node; },
    removeChild(node) { assert.equal(node, temporary); temporary = null; },
  };
  for (const result of [true, false, null]) {
    document.execCommand = command => {
      assert.equal(command, "copy");
      if (result === null) throw Error("unsupported");
      return result;
    };
    btnCopyInput.emit("click");
    await tick();
    assert.equal(selected, "手动粘贴");
    assert.equal(temporary, null);
    assert.match(toast.textContent, result ? /已复制/ : /手动选择复制/);
  }
});
