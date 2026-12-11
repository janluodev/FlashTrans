import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./browser.mjs";

function voiceApp(firstPermission, { slow = false, rate = 44100 } = {}) {
  const tracks = [], contexts = [], sockets = [], ports = [];
  const mediaDevices = {
    async getUserMedia() {
      const track = new EventTarget();
      track.stop = () => { track.stopped = true; };
      tracks.push(track);
      if (tracks.length === 1) await firstPermission;
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
  };

  class AudioNode {
    connect() {}
    disconnect() {}
  }
  class AudioContext {
    sampleRate = rate;
    state = "running";
    audioWorklet = { async addModule() {} };
    constructor() { contexts.push(this); }
    async resume() {}
    async close() { this.state = "closed"; }
    createMediaStreamSource() { return new AudioNode(); }
    createGain() { return Object.assign(new AudioNode(), { gain: {} }); }
  }
  class AudioWorkletNode extends AudioNode {
    port = { close() {} };
    constructor() { super(); ports.push(this.port); }
  }

  class WebSocket extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    constructor() {
      super();
      sockets.push(this);
      if (!slow) queueMicrotask(() => this.open());
    }
    open() {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.emit("open");
    }
    emit(type, data) {
      const event = Object.assign(new Event(type), { data });
      this.dispatchEvent(event);
      this["on" + type]?.(event);
    }
    receive(msg) { this.emit("message", JSON.stringify(msg)); }
    send(msg) { this.sent.push(msg); }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.emit("close"));
    }
  }

  const app = createApp({ AudioContext, AudioWorkletNode, WebSocket, navigator: { mediaDevices } });
  const { input, btnTranslate, btnClear } = app.elements;
  input.value = "原文";
  input.emit("input");
  const pointer = type => btnTranslate.emit(type, { pointerId: 1, button: 0 });
  async function hold() {
    pointer("pointerdown");
    await app.tick(500);
  }
  function assertReleased() {
    assert.equal(input.readOnly, false);
    assert.equal(btnClear.disabled, false);
    assert.equal(btnTranslate.disabled, false);
    assert.ok(tracks.every(track => track.stopped));
    assert.ok(contexts.every(ctx => ctx.state === "closed"));
    assert.ok(sockets.every(ws => ws.readyState === 3));
  }
  return { ...app, pointer, hold, assertReleased, input, tracks, contexts, sockets, ports };
}

test("短按只预热音频上下文，不申请麦克风或建立语音连接", async () => {
  const app = voiceApp();
  app.pointer("pointerdown");
  assert.equal(app.contexts.length, 1);
  await app.tick(499);
  app.pointer("pointerup");
  await app.tick();
  assert.equal(app.tracks.length, 0);
  assert.equal(app.sockets.length, 0);
  assert.deepEqual(app.requests.map(r => r.text), ["原文"]);
  app.assertReleased();
});

test("权限未决定时松手可立即重试，迟到的授权只释放旧麦克风", async () => {
  let grant;
  const app = voiceApp(new Promise(resolve => { grant = resolve; }));
  await app.hold();
  assert.equal(app.tracks.length, 1);
  assert.equal(app.sockets.length, 0);
  app.pointer("pointerup");
  await app.hold();
  assert.equal(app.sockets.length, 1);
  grant();
  await app.tick();
  assert.equal(app.tracks[0].stopped, true);
  assert.ok(!app.tracks[1].stopped);
  assert.equal(app.sockets.length, 1);
  assert.equal(app.sockets[0].readyState, 1);
  app.pointer("pointercancel");
  app.assertReleased();
});

test("权限弹窗关闭时只有仍在前台且按住按钮的页面才能开始录音", async () => {
  for (const focused of [false, true]) {
    let grant;
    const app = voiceApp(new Promise(resolve => { grant = resolve; }));
    await app.hold();
    app.window.emit("blur");
    app.document.hasFocus = () => focused;
    grant();
    await app.tick();
    assert.equal(app.sockets.length, focused ? 1 : 0);
    if (focused) app.pointer("pointercancel");
    assert.equal(app.requests.length, 0);
    app.assertReleased();
  }
});

test("临时识别时隐藏旧译文，取消录音恢复原文和译文", async () => {
  const app = voiceApp();
  app.document.emit("keydown", { key: "Enter", ctrlKey: true });
  await app.tick();
  assert.equal(app.elements.output.textContent, "OK");
  await app.hold();
  app.sockets[0].receive({ text: "新的原文" });
  assert.equal(app.elements.output.textContent, "译文将在此显示");
  app.pointer("pointercancel");
  assert.equal(app.input.value, "原文");
  assert.equal(app.elements.output.textContent, "OK");
  assert.equal(app.requests.length, 1);
  app.assertReleased();
});

for (const event of ["pointercancel", "pagehide", "blur", "lostpointercapture"]) {
  test(event + " 取消录音，保留原文并恢复控件", async () => {
    const app = voiceApp();
    await app.hold();
    app.sockets[0].receive({ text: "临时识别" });
    assert.equal(app.input.value, "临时识别");
    if (event === "pagehide" || event === "blur") app.window.emit(event);
    else app.pointer(event);
    await app.tick();
    assert.equal(app.input.value, "原文");
    assert.equal(app.requests.length, 0);
    app.assertReleased();
  });
}

test("语音意外断开，临时识别结果不自动送译", async () => {
  const app = voiceApp();
  await app.hold();
  app.sockets[0].receive({ text: "半句话" });
  app.sockets[0].close();
  await app.tick();
  app.pointer("pointerup");
  await app.tick();
  assert.equal(app.requests.length, 0);
  app.assertReleased();
});

test("仍在长按时意外收到末包，保留识别文本但不提前送译", async () => {
  const app = voiceApp();
  await app.hold();
  app.sockets[0].receive({ text: "还没说完", final: true });
  app.pointer("pointerup");
  await app.tick();
  assert.equal(app.input.value, "还没说完");
  assert.match(app.elements.toast.textContent, /提前结束/);
  assert.equal(app.requests.length, 0);
  app.assertReleased();
});

test("授权后才建连，松手释放麦克风，只有最终结果触发一次翻译", async () => {
  let grant;
  const app = voiceApp(new Promise(resolve => { grant = resolve; }));
  await app.hold();
  assert.equal(app.sockets.length, 0);
  grant();
  await app.tick();
  const ws = app.sockets[0];
  ws.receive({ text: "临时识别", final: false });
  app.pointer("pointerup");
  await app.tick();
  assert.equal(app.tracks[0].stopped, true);
  assert.equal(app.requests.length, 0);
  ws.receive({ text: "最终识别", final: true });
  await app.tick();
  assert.deepEqual(app.requests.map(r => r.text), ["最终识别"]);
  app.assertReleased();
});

test("44.1 kHz 分块输入无累计漂移，尾包先于 stop", async () => {
  const app = voiceApp();
  await app.hold();
  const ws = app.sockets[0];
  // 1.01 秒音频应转为 16,160 个 16 位采样，按 200 毫秒一包发送。
  const samples = new Float32Array(44541).fill(0.5);
  for (let i = 0; i < samples.length; i += 128) {
    app.ports[0].onmessage({ data: samples.subarray(i, i + 128) });
  }
  app.pointer("pointerup");
  await app.tick();
  assert.deepEqual(ws.sent.slice(0, -1).map(frame => frame.byteLength),
    [6400, 6400, 6400, 6400, 6400, 320]);
  assert.equal(JSON.parse(ws.sent.at(-1)).type, "stop");
});

test("发送 stop 后 8 秒仍无最终结果，关闭连接并解锁，不提交临时文本", async () => {
  const app = voiceApp();
  await app.hold();
  app.sockets[0].receive({ text: "临时识别" });
  app.pointer("pointerup");
  await app.tick(7999);
  assert.equal(app.input.readOnly, true);
  await app.tick(1);
  assert.equal(app.requests.length, 0);
  app.assertReleased();
});

test("松手后等待握手不占用最终识别时间，握手仍有截止时间", async () => {
  const app = voiceApp(null, { slow: true, rate: 16000 });
  await app.hold();
  app.ports[0].onmessage({ data: new Float32Array(3200) });
  app.pointer("pointerup");
  assert.ok(app.tracks[0].stopped);
  await app.tick(9000);
  const ws = app.sockets[0];
  ws.open();
  assert.equal(ws.sent.length, 2);
  assert.equal(ws.sent[0].byteLength, 6400);
  assert.equal(JSON.parse(ws.sent[1]).type, "stop");
  await app.tick(4000);
  ws.receive({ text: "最终结果", final: true });
  await app.tick();
  assert.deepEqual(app.requests, [{ text: "最终结果" }]);
  app.assertReleased();

  const stalled = voiceApp(null, { slow: true });
  await stalled.hold();
  stalled.pointer("pointerup");
  await stalled.tick(15000);
  assert.match(stalled.elements.toast.textContent, /启动超时/);
  stalled.assertReleased();
});

test("服务端到时后等候最终文本，不重复发送 stop，超时仍能退出", async () => {
  const app = voiceApp();
  await app.hold();
  app.sockets[0].receive({ type: "timeout" });
  assert.ok(app.tracks[0].stopped);
  assert.equal(app.sockets[0].sent.length, 0);
  await app.tick(8000);
  assert.match(app.elements.toast.textContent, /等待识别结果超时/);
  app.assertReleased();
});

test("松手早于握手时缓存语音，建立连接后按顺序发出完整包、尾包和 stop", async () => {
  const app = voiceApp(null, { slow: true, rate: 16000 });
  await app.hold();
  const ws = app.sockets[0];
  const audio = new Float32Array(3202);
  audio.set([-1.5, 1.5], 3200);
  app.ports[0].onmessage({ data: audio });
  app.pointer("pointerup");
  assert.equal(ws.sent.length, 0);
  ws.open();
  assert.equal(ws.sent[0].byteLength, 6400);
  assert.deepEqual([...ws.sent[1]], [-32768, 32767]);
  assert.deepEqual(JSON.parse(ws.sent[2]), { type: "stop" });
  ws.receive({ text: "你好", final: true });
  await app.tick();
  app.assertReleased();
});

test("空白末包不会触发临时文本送译或清空原文", async () => {
  for (const partial of ["", "临时"]) {
    const app = voiceApp();
    await app.hold();
    const ws = app.sockets[0];
    if (partial) ws.receive({ text: partial, final: false });
    app.pointer("pointerup");
    ws.receive({ text: partial ? "" : "  ", final: true });
    await app.tick();
    assert.equal(app.requests.length, 0);
    assert.equal(app.input.value, partial || "原文");
    app.assertReleased();
  }
});

test("握手卡住、麦克风断开或触及录音时限时释放资源", async () => {
  const stalled = voiceApp(null, { slow: true });
  await stalled.hold();
  await stalled.tick(15000);
  stalled.assertReleased();

  const unplugged = voiceApp();
  await unplugged.hold();
  unplugged.tracks[0].dispatchEvent(new Event("ended"));
  unplugged.assertReleased();

  const timed = voiceApp();
  await timed.hold();
  await timed.tick(60000);
  assert.equal(timed.tracks[0].stopped, true);
  assert.equal(timed.sockets[0].sent.length, 1);
  timed.pointer("pointerup");
  timed.sockets[0].receive({ type: "timeout" });
  timed.sockets[0].receive({ text: "结果", final: true });
  await timed.tick();
  assert.deepEqual(timed.requests, [{ text: "结果" }]);
  timed.assertReleased();
});

test("禁止麦克风、非主键与第二指针不干扰文本翻译和录音", async () => {
  const denied = voiceApp();
  denied.context.navigator.mediaDevices.getUserMedia = async () => { throw Error("denied"); };
  await denied.hold();
  assert.equal(denied.sockets.length, 0);
  assert.match(denied.elements.toast.textContent, /麦克风/);
  denied.assertReleased();
  denied.pointer("pointerdown");
  denied.pointer("pointerup");
  await denied.tick();
  assert.deepEqual(denied.requests, [{ text: "原文" }]);

  const app = voiceApp();
  const btn = app.elements.btnTranslate;
  btn.emit("pointerdown", { button: 2, pointerId: 2 });
  await app.tick(1000);
  assert.equal(app.tracks.length, 0);
  await app.hold();
  btn.emit("pointerup", { button: 0, pointerId: 2 });
  assert.ok(!app.tracks[0].stopped);
  app.document.hidden = true;
  app.document.emit("visibilitychange");
  app.assertReleased();
});

test("不支持录音时长按给出提示，短按仍能翻译", async () => {
  const app = voiceApp();
  app.context.AudioContext = class { constructor() { throw Error("unsupported"); } };
  await app.hold();
  assert.match(app.elements.toast.textContent, /录音/);
  assert.equal(app.tracks.length, 0);
  app.pointer("pointerup");
  app.pointer("pointerdown");
  app.pointer("pointerup");
  await app.tick();
  assert.deepEqual(app.requests, [{ text: "原文" }]);
  app.assertReleased();
});

test("音频模块加载或 WebSocket 发送失败也释放录音资源", async () => {
  const unsupported = voiceApp();
  unsupported.pointer("pointerdown");
  unsupported.contexts[0].audioWorklet.addModule = async () => { throw Error("load failed"); };
  await unsupported.tick(500);
  unsupported.assertReleased();

  const broken = voiceApp();
  await broken.hold();
  broken.sockets[0].send = () => { throw Error("closed"); };
  broken.pointer("pointerup");
  assert.equal(broken.requests.length, 0);
  broken.assertReleased();
});
