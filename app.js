/* FlashTrans 前端逻辑 */

// 在文档约定的本地开发地址上只连接本地 Worker，避免误用生产配额。
const WORKER_URL = ["http://localhost:8000", "http://127.0.0.1:8000"].includes(location.origin)
  ? "http://127.0.0.1:8787/" : "https://api.flashtrans.xyz/";
const MAX_TEXT_LEN = 8000;

const input = document.getElementById("input");
const output = document.getElementById("output");
const directionTag = document.getElementById("directionTag");
const charCount = document.getElementById("charCount");
const statusEl = document.getElementById("status");
const btnTranslate = document.getElementById("btnTranslate");
const btnPaste = document.getElementById("btnPaste");
const btnCopyInput = document.getElementById("btnCopyInput");
const btnClear = document.getElementById("btnClear");
const btnCopyOutput = document.getElementById("btnCopyOutput");
const toastEl = document.getElementById("toast");

let translated = ""; // 当前译文纯文本
let activeTranslation = null;
let inputRevision = 0;
let toastTimer = null;

/* ---------- 工具 ---------- */

function showToast(msg, isError = false) {
  toastEl.textContent = msg;
  toastEl.classList.toggle("error", isError);
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2600);
}

// 与 Worker 端保持一致的方向检测：汉字占比 > 30% 判为中→英
function detectDirection(text) {
  const cjk = (text.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
  const latin = (text.match(/[a-zA-Z]/g) || []).length;
  if (cjk + latin === 0) return null;
  return cjk / (cjk + latin) > 0.3 ? "zh2en" : "en2zh";
}

function refreshMeta() {
  const text = input.value;
  const tooLong = text.trim().length > MAX_TEXT_LEN;
  charCount.textContent = text.length + (tooLong ? " / " + MAX_TEXT_LEN : "") + " 字";
  charCount.classList.toggle("over-limit", tooLong);
  input.setAttribute("aria-invalid", String(tooLong));
  const dir = detectDirection(text);
  if (!dir) {
    directionTag.textContent = "自动检测";
    directionTag.classList.add("idle");
  } else {
    directionTag.textContent = dir === "zh2en" ? "中 → 英" : "EN → 中";
    directionTag.classList.remove("idle");
  }
}

function clearOutput() {
  if (!translated) return;
  translated = "";
  output.innerHTML = '<span class="placeholder">译文将在此显示</span>';
}

async function copyText(text, okMsg) {
  if (!text) {
    showToast("暂无可复制的内容", true);
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMsg);
  } catch {
    // 降级：临时 textarea + execCommand
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      if (document.execCommand("copy")) {
        showToast(okMsg);
      } else {
        showToast("复制失败，请手动选择复制", true);
      }
    } catch {
      showToast("复制失败，请手动选择复制", true);
    }
    document.body.removeChild(ta);
  }
}

/* ---------- 翻译 ---------- */

function setLoading(on, status = "") {
  btnTranslate.disabled = on;
  output.setAttribute("aria-busy", String(on));
  statusEl.textContent = on ? "翻译中…" : status;
}

// 原文改变后，旧请求即使稍后返回，也不能再写入界面或结束新请求。
function sourceChanged() {
  inputRevision++;
  activeTranslation?.abort();
  activeTranslation = null;
  setLoading(false);
  clearOutput();
  refreshMeta();
}

async function readTranslation(body, signal, armWatchdog) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue; // 忽略 SSE 心跳和空行
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === "[DONE]") return;
        let event;
        try {
          event = JSON.parse(data);
        } catch {
          throw new Error("译文数据损坏，请重试");
        }
        if (event?.error || !Array.isArray(event?.choices)) throw new Error("翻译服务响应异常，请重试");
        if (event.usage && !event.choices.length) continue;
        const choice = event.choices[0];
        // 结束帧可以只带 finish_reason。其余帧必须包含对象形式的 delta。
        const chunk = choice?.delta ?? (choice?.finish_reason ? {} : null);
        if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) {
          throw new Error("译文数据损坏，请重试");
        }
        const delta = chunk.content;
        if (delta != null && typeof delta !== "string") throw new Error("译文数据损坏，请重试");
        if (delta) {
          armWatchdog();
          if (translated) output.firstChild.appendData(delta);
          else output.textContent = delta;
          translated += delta;
        }
        if (choice.finish_reason && choice.finish_reason !== "stop") {
          throw new Error(choice.finish_reason === "length"
            ? "译文达到长度上限，请分段翻译" : "翻译提前结束，请重试");
        }
      }
      if (done) throw new Error("译文传输中断，请重试");
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function translate() {
  if (activeTranslation || voice || press) return;
  const text = input.value.trim();
  if (!text) return showToast("请先输入要翻译的内容", true);
  if (text.length > MAX_TEXT_LEN) {
    return showToast("单次最多翻译 " + MAX_TEXT_LEN + " 字，请分段提交", true);
  }
  const ctrl = new AbortController();
  activeTranslation = ctrl;
  setLoading(true);
  clearOutput();
  let watchdog, status = "";
  const armWatchdog = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => ctrl.abort(), 20_000);
  };
  try {
    armWatchdog();
    const resp = await fetch(WORKER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: ctrl.signal,
    });
    ctrl.signal.throwIfAborted();
    if (!resp.ok) {
      const error = await resp.json().catch(() => null);
      throw new Error(error?.error || "请求失败（HTTP " + resp.status + "）");
    }
    if (!resp.body) throw new Error("服务响应异常，请稍后重试");
    await readTranslation(resp.body, ctrl.signal, armWatchdog);
    if (activeTranslation === ctrl && !translated.trim()) showToast("未收到译文，请重试", true);
  } catch (err) {
    if (activeTranslation !== ctrl) return;
    if (translated) status = "译文不完整";
    showToast(ctrl.signal.aborted ? "翻译超时，请检查网络后重试" :
      err instanceof TypeError ? "网络或数据异常，请稍后重试" : err.message, true);
  } finally {
    clearTimeout(watchdog);
    if (activeTranslation === ctrl) {
      activeTranslation = null;
      setLoading(false, status);
    }
  }
}

/* ---------- 语音输入（长按翻译按钮） ---------- */

const ASR_URL = WORKER_URL.replace(/^http/, "ws") + "asr";
const LONG_PRESS_MS = 500;
const VOICE_MAX_MS = 60_000;
const SAMPLE_RATE = 16_000;
const FRAME_SAMPLES = 3200; // 200ms 单声道 PCM16，6400 字节
let press = null; // 只响应首个指针
let voice = null; // 异步回调只操作自己的会话

// iOS 需要在手势内唤醒 AudioContext。音频初始化失败时，短按仍可翻译。
function prepareAudio() {
  if (typeof AudioContext === "undefined") return null;
  let ctx;
  try {
    ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  } catch {
    try { ctx = new AudioContext(); } catch { return null; }
  }
  if (ctx.state === "suspended") ctx.resume().catch(() => {});
  return ctx;
}

function closeAudio(ctx) {
  if (ctx && ctx.state !== "closed") ctx.close().catch(() => {});
}

function setVoiceUI(active) {
  btnTranslate.classList.toggle("recording", active);
  btnTranslate.textContent = active ? "准备中…" : "翻 译";
  for (const button of [btnPaste, btnCopyInput, btnClear, btnCopyOutput]) button.disabled = active;
  input.readOnly = active;
}

// 握手和等候最终识别结果分别计时，避免慢连接挤占收尾时间。
function waitForFinal(session) {
  clearTimeout(session.timer);
  session.timer = setTimeout(() => endVoice(session, "等待识别结果超时，请重试"), 8000);
}

// 连接建立前短暂保留已录音频，松手时尾包必须先于 stop 发出。
function flushAudio(session) {
  const ws = session.ws;
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    for (const frame of session.queue) ws.send(frame);
    session.queue.length = 0;
    if (session.finishing) {
      ws.send(JSON.stringify({ type: "stop" }));
      waitForFinal(session);
    }
  } catch {
    endVoice(session, "语音发送失败，请重试");
  }
}

// 每个输入样本占 16000 个时间单位，每个输出样本占 sampleRate 个单位。
// 跨块保留不足一个输出样本的累积值，避免在 44.1kHz 等采样率下逐块取整漂移。
function pushAudio(session, samples) {
  const rate = session.audioCtx.sampleRate;
  for (const sample of samples) {
    let left = SAMPLE_RATE;
    while (left > 0) {
      const portion = Math.min(left, rate - session.phase);
      session.sum += sample * portion;
      session.phase += portion;
      left -= portion;
      if (session.phase < rate) continue;
      const s = Math.max(-1, Math.min(1, session.sum / rate));
      session.frame[session.offset++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      session.sum = session.phase = 0;
      if (session.offset === FRAME_SAMPLES) {
        session.queue.push(session.frame);
        session.frame = new Int16Array(FRAME_SAMPLES);
        session.offset = 0;
        flushAudio(session);
      }
    }
  }
}

function stopLocalAudio(session) {
  clearInterval(session.countTimer);
  if (session.node) session.node.port.onmessage = null;
  for (const key of ["source", "node", "gain"]) {
    try { session[key]?.disconnect(); } catch { /* 节点已断开，继续释放麦克风 */ }
    session[key] = null;
  }
  session.stream?.getTracks().forEach(track => track.stop());
  session.stream = null;
  closeAudio(session.audioCtx);
  session.audioCtx = null;
}

function endVoice(session, error = "", cancelled = false) {
  if (voice !== session) return;
  voice = null;
  press = null;
  clearTimeout(session.timer);
  stopLocalAudio(session);
  try { session.ws?.close(); } catch { /* 已关闭 */ }
  setVoiceUI(false);
  if (cancelled) input.value = session.original;
  if (input.value !== session.original) {
    sourceChanged();
  } else {
    if (session.previousOutput) {
      translated = session.previousOutput;
      output.textContent = translated;
      statusEl.textContent = session.previousStatus;
    }
    refreshMeta();
  }
  if (cancelled) return;
  if (error) return showToast(error, true);
  translate();
}

function finishVoice(session, serverTimeout = false) {
  if (session.finishing) return;
  if (!session.node) return endVoice(session, "", true);
  session.finishing = true;
  btnTranslate.textContent = "识别中…";
  stopLocalAudio(session);
  if (serverTimeout) return waitForFinal(session);
  if (session.offset) session.queue.push(session.frame.subarray(0, session.offset));
  flushAudio(session);
}

function connectVoice(session) {
  const ws = session.ws = new WebSocket(ASR_URL);
  ws.onopen = () => {
    if (voice !== session) return;
    if (session.node && !session.finishing) clearTimeout(session.timer);
    flushAudio(session);
  };
  ws.onerror = ws.onclose = () => endVoice(session, "语音服务连接中断，请重试");
  ws.onmessage = (event) => {
    if (voice !== session) return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { /* 下方统一报错 */ }
    if (!msg || typeof msg !== "object") return endVoice(session, "语音服务响应异常");
    if (msg.error) return endVoice(session, msg.error);
    if (msg.type === "timeout") return finishVoice(session, true);
    const text = typeof msg.text === "string" ? msg.text.trim() : "";
    if (text) {
      if (text !== session.original && translated) {
        session.previousOutput = translated;
        session.previousStatus = statusEl.textContent;
        clearOutput();
        statusEl.textContent = "";
      }
      input.value = text;
      refreshMeta();
    }
    // 空末包不能把上一条临时识别结果当成已确认的译文来源。
    if (msg.final === true) {
      if (!text) return endVoice(session, "未收到最终识别结果，请重试");
      if (!session.finishing) return endVoice(session, "录音提前结束，请确认原文后手动翻译");
      endVoice(session);
    }
  };
}

async function startVoice(audioCtx) {
  const session = voice = {
    audioCtx, original: input.value, finishing: false,
    queue: [], frame: new Int16Array(FRAME_SAMPLES), offset: 0, phase: 0, sum: 0,
  };
  inputRevision++;
  setVoiceUI(true);
  if (!audioCtx?.audioWorklet || !navigator.mediaDevices?.getUserMedia) {
    return endVoice(session, "语音输入需要 HTTPS 和支持录音的浏览器");
  }
  session.timer = setTimeout(() => endVoice(session, "语音启动超时，请检查权限和网络"), 15_000);
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
  } catch {
    return endVoice(session, "无法访问麦克风，请检查浏览器权限设置");
  }
  // 权限弹窗可能在松手甚至下一次录音后才返回。
  if (voice !== session) {
    stream.getTracks().forEach(track => track.stop());
    return;
  }
  session.stream = stream;
  // 权限弹窗可能短暂抢走焦点。授权返回时页面仍在后台则立即归还麦克风。
  if (document.hidden || !document.hasFocus()) {
    return endVoice(session, "页面已失去焦点，请重新长按录音");
  }
  try {
    for (const track of stream.getTracks()) {
      track.addEventListener("ended", () => endVoice(session, "麦克风已断开，请重试"), { once: true });
    }
    connectVoice(session);
    await Promise.all([audioCtx.resume(), audioCtx.audioWorklet.addModule("recorder-worklet.js?v=20261212")]);
    if (voice !== session) return;
    session.source = audioCtx.createMediaStreamSource(stream);
    session.node = new AudioWorkletNode(audioCtx, "recorder");
    session.gain = audioCtx.createGain();
    session.gain.gain.value = 0; // 静音挂载，驱动 worklet 运行
    session.source.connect(session.node);
    session.node.connect(session.gain);
    session.gain.connect(audioCtx.destination);
    session.node.port.onmessage = (e) => {
      if (voice === session && !session.finishing) pushAudio(session, e.data);
    };
    session.node.onprocessorerror = () => endVoice(session, "录音中断，请重试");
    if (session.ws.readyState === WebSocket.OPEN) clearTimeout(session.timer);
    btnTranslate.textContent = "正在聆听…";
    const startedAt = Date.now();
    session.countTimer = setInterval(() => {
      const remaining = Math.ceil((VOICE_MAX_MS - (Date.now() - startedAt)) / 1000);
      if (remaining <= 0) finishVoice(session);
      else if (remaining <= 10) btnTranslate.textContent = "松开发送 · " + remaining + "s";
    }, 250);
  } catch {
    endVoice(session, "语音启动失败，请检查浏览器和网络");
  }
}

/* ---------- 事件绑定 ---------- */

input.addEventListener("input", sourceChanged);

btnTranslate.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || press || activeTranslation || voice) return;
  e.preventDefault();
  const pointer = press = { id: e.pointerId, ctx: prepareAudio() };
  try { btnTranslate.setPointerCapture(e.pointerId); } catch { /* 使用页面上的松手事件 */ }
  pointer.timer = setTimeout(() => {
    if (press !== pointer) return;
    startVoice(pointer.ctx);
  }, LONG_PRESS_MS);
});

function releasePress(event, cancelled) {
  if (!press || press.id !== event.pointerId) return;
  const pointer = press;
  press = null;
  clearTimeout(pointer.timer);
  if (voice) {
    if (cancelled) endVoice(voice, "", true);
    else finishVoice(voice);
  } else {
    closeAudio(pointer.ctx);
    if (!cancelled) translate();
  }
}

for (const target of [btnTranslate, window]) {
  target.addEventListener("pointerup", e => releasePress(e, false));
  target.addEventListener("pointercancel", e => releasePress(e, true));
}
btnTranslate.addEventListener("lostpointercapture", e => releasePress(e, true));
btnTranslate.addEventListener("contextmenu", e => e.preventDefault());
// 键盘和辅助技术生成的点击没有指针事件。
btnTranslate.addEventListener("click", e => { if (e.detail === 0) translate(); });

function cancelRecording() {
  if (press) releasePress({ pointerId: press.id }, true);
  if (voice) endVoice(voice, "", true);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) cancelRecording();
});
window.addEventListener("blur", () => {
  // 权限弹窗也可能导致失焦。已有录音流或尚未到达长按阈值时才取消。
  if (press && (!voice || voice.stream)) cancelRecording();
});
window.addEventListener("pagehide", () => {
  cancelRecording();
  inputRevision++; // 忽略尚未返回的剪贴板读取
  if (activeTranslation) sourceChanged();
});

document.addEventListener("keydown", (e) => {
  if (!e.isComposing && (e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    translate();
  }
});

btnPaste.addEventListener("click", async () => {
  const revision = ++inputRevision;
  try {
    const text = await navigator.clipboard.readText();
    if (revision !== inputRevision) return;
    if (!text) return showToast("剪贴板为空", true);
    input.value = text;
    sourceChanged();
    input.focus();
  } catch {
    if (revision !== inputRevision) return;
    showToast("无法读取剪贴板，请使用 Ctrl / ⌘ + V 手动粘贴", true);
    input.focus();
  }
});

btnCopyInput.addEventListener("click", () => copyText(input.value, "已复制原文"));
btnCopyOutput.addEventListener("click", () => copyText(translated, "已复制译文"));
btnClear.addEventListener("click", () => {
  input.value = "";
  sourceChanged();
  input.focus();
});

refreshMeta();

if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
