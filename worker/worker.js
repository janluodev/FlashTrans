/**
 * FlashTrans API 代理 Worker
 * - 密钥与翻译提示词均以 Cloudflare Secrets 注入，源码中不含任何明文机密
 * - 按 IP 限流 + 输入截断 + Origin 校验，防止端点被滥用
 */

const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";
const DEFAULT_MODEL = "deepseek-flash";
const TEMPERATURE = 0.8;

const MAX_TEXT_LEN = 8000; // 单次输入上限（字符）
const MAX_BODY_LEN = 65536; // 请求体上限（字节）
const RATE_PER_MIN = 20; // 每 IP 每分钟上限
const RATE_PER_DAY = 200; // 每 IP 每天上限
const DAY_MS = 86_400_000;

const ALLOWED_ORIGINS = [
  "https://janluodev.github.io",
  "https://www.flashtrans.xyz",
  "https://flashtrans.xyz",
  "http://www.flashtrans.xyz",
  "http://flashtrans.xyz",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
];

// 每实例内存计数器（多实例下为近似限流，足够挡住常规滥用）
const rateMap = new Map();

// Map 按 dayStart 的先后插入。连同不再访问的 IP 一起清理，遇到未过期项即止。
function expireRecords(records, now) {
  for (const [ip, rec] of records) {
    if (now - rec.dayStart < DAY_MS) break;
    if (!rec.activeUntil || rec.activeUntil <= now) records.delete(ip);
  }
}

function checkRate(ip) {
  const now = Date.now();
  expireRecords(rateMap, now);
  let rec = rateMap.get(ip);
  if (!rec) {
    rec = { minStart: now, minCount: 0, dayStart: now, dayCount: 0 };
    rateMap.set(ip, rec);
  }
  if (now - rec.minStart >= 60_000) {
    rec.minStart = now;
    rec.minCount = 0;
  }
  if (rec.minCount >= RATE_PER_MIN || rec.dayCount >= RATE_PER_DAY) return false;
  rec.minCount += 1;
  rec.dayCount += 1;
  return true;
}

// 汉字占比 > 30% 判为中→英，与前端 app.js 的规则一致
function detectDirection(text) {
  const cjk = (text.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g) || []).length;
  const latin = (text.match(/[a-zA-Z]/g) || []).length;
  if (cjk + latin === 0) return "en2zh";
  return cjk / (cjk + latin) > 0.3 ? "zh2en" : "en2zh";
}

function corsHeaders(origin) {
  const h = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  if (ALLOWED_ORIGINS.includes(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
  }
  return h;
}

// 仅限制等待响应头的时间，不掐断已经建立的流或 WebSocket。
async function fetchWithTimeout(url, init, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function json(data, status, base) {
  const headers = new Headers(base);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers });
}

async function readBodyWithLimit(request) {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_LEN) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
}

/* ---------------- 豆包流式 ASR 代理（/asr） ----------------
 * 浏览器发裸 PCM（16k/16bit/单声道）+ JSON 控制消息；
 * Worker 负责火山鉴权、二进制帧编解码（无压缩）、配额与收尾时序。
 */
const ASR_URL = "https://openspeech.bytedance.com/api/v3/sauc/bigmodel_async";
const ASR_HANDSHAKE_MS = 10_000;
const ASR_MAX_SESSION_MS = 60_000; // 单会话硬顶 60s
const ASR_FINAL_WAIT_MS = 5_000;
const ASR_MAX_AUDIO_FRAME_BYTES = 6400; // 与前端 200ms PCM 包一致
const ASR_BYTES_PER_SECOND = 16_000 * 2;
const ASR_DAILY_SECONDS = 1_800; // 每 IP 每日 30 分钟

// ip -> { activeUntil, dayStart, daySeconds }（内存近似计数）
const asrMap = new Map();

// 构造火山二进制帧：4 字节头 + 4 字节大端长度 + payload
function asrFrame(headerByte1, headerByte2, payload) {
  const out = new Uint8Array(8 + payload.length);
  out[0] = 0x11; // version 1, header size 1
  out[1] = headerByte1;
  out[2] = headerByte2;
  out[3] = 0x00;
  new DataView(out.buffer).setUint32(4, payload.length);
  out.set(payload, 8);
  return out;
}

async function handleAsr(request, env, origin) {
  const base = corsHeaders(origin);
  if (request.method !== "GET") {
    return json({ error: "Method not allowed" }, 405, base);
  }
  if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
    return json({ error: "Expected WebSocket" }, 426, base);
  }
  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return json({ error: "Forbidden origin" }, 403, base);
  }
  if (!env.DOUBAO_API_KEY) {
    return json({ error: "语音服务配置异常，请联系站点管理员" }, 503, base);
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const now = Date.now();
  expireRecords(asrMap, now);
  const previous = asrMap.get(ip);
  if (previous?.activeUntil > now) {
    return json({ error: "已有进行中的语音会话，请稍后再试" }, 429, base);
  }
  if (previous?.daySeconds >= ASR_DAILY_SECONDS) {
    return json({ error: "今日语音额度已用完，请明天再试" }, 429, base);
  }
  // 在首次 await 前独占，运行时中断请求时也会自动过期。旧会话只能释放自己的记录。
  const rec = {
    dayStart: previous?.dayStart ?? now,
    daySeconds: previous?.daySeconds ?? 0,
    activeUntil: now + ASR_HANDSHAKE_MS + ASR_MAX_SESSION_MS + ASR_FINAL_WAIT_MS,
  };
  asrMap.set(ip, rec);

  // 出站连接火山（鉴权头只在服务端出现）
  let vsResp;
  try {
    vsResp = await fetchWithTimeout(ASR_URL, {
      headers: {
        Upgrade: "websocket",
        "X-Api-Key": env.DOUBAO_API_KEY,
        "X-Api-Resource-Id": env.ASR_RESOURCE_ID || "volc.seedasr.sauc.duration",
        "X-Api-Connect-Id": crypto.randomUUID(),
        "X-Api-Request-Id": crypto.randomUUID(),
        "X-Api-Sequence": "-1",
      },
    }, ASR_HANDSHAKE_MS);
  } catch {
    rec.activeUntil = 0;
    return json({ error: "语音识别服务暂不可用，请稍后重试" }, 502, base);
  }
  const volcano = vsResp.webSocket;
  if (!volcano) {
    rec.activeUntil = 0;
    if (vsResp.body) await vsResp.body.cancel().catch(() => {});
    return json({ error: "语音识别服务握手失败" }, 502, base);
  }

  const startedAt = Date.now();
  const maxMs = Math.min(ASR_MAX_SESSION_MS, (ASR_DAILY_SECONDS - rec.daySeconds) * 1000);
  const maxBytes = ASR_BYTES_PER_SECOND * maxMs / 1000;
  let server;
  let ended = false;
  let finishing = false;
  let audioBytes = 0;
  let timer;

  const end = () => {
    if (ended) return;
    ended = true;
    rec.activeUntil = 0;
    // 快速上传时也按实际 PCM 时长扣减，不能仅依靠连接时长。
    const elapsed = Math.min(maxMs, Date.now() - startedAt);
    rec.daySeconds += Math.max(1, Math.ceil(elapsed / 1000), Math.ceil(audioBytes / ASR_BYTES_PER_SECOND));
    clearTimeout(timer);
    try { volcano.close(1000); } catch { /* 已关闭 */ }
    try { server?.close(1000); } catch { /* 已关闭 */ }
  };

  const sendClient = (obj) => {
    try { server.send(JSON.stringify(obj)); } catch { end(); }
  };

  const fail = (error) => {
    if (ended) return;
    sendClient({ error });
    end();
  };

  const finish = (timeout = false) => {
    if (finishing || ended) return;
    finishing = true;
    clearTimeout(timer);
    if (timeout) sendClient({ type: "timeout" });
    if (ended) return;
    timer = setTimeout(() => fail("等待语音识别结果超时，请重试"), ASR_FINAL_WAIT_MS);
    try {
      volcano.send(asrFrame(0x22, 0x00, new Uint8Array(0)));
    } catch {
      fail("识别服务连接异常");
    }
  };

  const onResult = ({ data }) => {
    if (ended) return;
    const invalid = "识别服务返回了异常数据包";
    const pl = new Uint8Array(data);
    if (pl.length < 8 || (pl[0] >> 4) !== 1) return fail(invalid);
    const mtype = pl[1] >> 4;
    const flags = pl[1] & 0x0f;
    const view = new DataView(pl.buffer, pl.byteOffset, pl.byteLength);
    let off = (pl[0] & 0x0f) * 4;
    if (off < 4 || off + 4 > pl.length) return fail(invalid);
    if (mtype === 0b1111) {
      // 上游错误正文和关闭原因可能含鉴权或账户细节，仅转发错误码。
      return fail("语音识别错误（" + view.getUint32(off) + "）");
    }
    if (mtype !== 0b1001) return;
    if (flags & 0b01) off += 4; // sequence 字段条件存在
    if (off + 4 > pl.length) return fail(invalid);
    const psize = view.getUint32(off);
    off += 4;
    if (off + psize > pl.length) return fail(invalid);
    let payload;
    try {
      payload = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(pl.subarray(off, off + psize)));
    } catch {
      return fail(invalid);
    }
    if (!payload || typeof payload !== "object") return fail(invalid);
    const result = payload.result || {};
    const utt = result.utterances || [];
    const isFinal = (flags & 0b0010) !== 0;
    sendClient({
      text: typeof result.text === "string" ? result.text : "",
      definite: !!utt[utt.length - 1]?.definite,
      duration: payload.audio_info?.duration || 0,
      final: isFinal,
    });
    if (isFinal) end();
  };

  const onAudio = ({ data }) => {
    if (ended || finishing) return;
    if (typeof data === "string") {
      try {
        if (JSON.parse(data)?.type === "stop") finish();
      } catch { /* 非 JSON 忽略 */ }
      return;
    }
    if (!data.byteLength || data.byteLength > ASR_MAX_AUDIO_FRAME_BYTES || data.byteLength % 2 !== 0) {
      return fail("音频数据格式或大小异常");
    }
    if (audioBytes + data.byteLength > maxBytes) return finish(true);
    try {
      volcano.send(asrFrame(0x20, 0x00, new Uint8Array(data)));
      audioBytes += data.byteLength;
      if (audioBytes === maxBytes) finish(true);
    } catch {
      fail("识别服务连接异常");
    }
  };

  try {
    const pair = new WebSocketPair();
    server = pair[1];
    // accept 前指定二进制类型，同步按序处理音频、stop、最终结果与 close。
    volcano.binaryType = server.binaryType = "arraybuffer";
    volcano.addEventListener("message", onResult);
    volcano.addEventListener("close", () => fail("识别服务连接已关闭"));
    volcano.addEventListener("error", () => fail("识别服务连接异常"));
    server.addEventListener("message", onAudio);
    server.addEventListener("close", end);
    server.addEventListener("error", end);
    timer = setTimeout(() => finish(true), maxMs);
    volcano.accept();
    server.accept();

    const initPayload = new TextEncoder().encode(JSON.stringify({
      user: { uid: "flashtrans-web" },
      audio: { format: "pcm", rate: 16000, bits: 16, channel: 1 },
      request: { model_name: "bigmodel", enable_itn: true, enable_punc: true },
    }));
    volcano.send(asrFrame(0x10, 0x10, initPayload));
    return new Response(null, { status: 101, webSocket: pair[0] });
  } catch {
    end();
    return json({ error: "语音识别服务初始化失败" }, 502, base);
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const base = corsHeaders(origin);

    const { pathname } = new URL(request.url);
    if (pathname === "/asr") {
      return handleAsr(request, env, origin);
    }
    if (pathname !== "/") {
      return json({ error: "Not found" }, 404, base);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: base });
    }
    if (origin && !ALLOWED_ORIGINS.includes(origin)) {
      return json({ error: "Forbidden origin" }, 403, base);
    }
    if (request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405, base);
    }

    const contentLength = +(request.headers.get("Content-Length") || 0);
    if (contentLength > MAX_BODY_LEN) {
      return json({ error: "请求体过大" }, 413, base);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (!checkRate(ip)) {
      return json(
        { error: "请求过于频繁，请稍后再试（限流：每分钟 20 次，每天 200 次）" },
        429,
        base
      );
    }

    let text;
    try {
      const rawBody = await readBodyWithLimit(request);
      if (rawBody === null) {
        return json({ error: "请求体过大" }, 413, base);
      }
      const body = JSON.parse(rawBody);
      text = typeof body.text === "string" ? body.text : "";
    } catch {
      return json({ error: "请求格式错误" }, 400, base);
    }
    if (text.length > MAX_TEXT_LEN) {
      // 兼容既有客户端，避免截断 emoji 等字符的 UTF-16 代理对。
      text = text.slice(0, MAX_TEXT_LEN).replace(/[\uD800-\uDBFF]$/, "");
    }
    if (!text.trim()) {
      return json({ error: "请输入要翻译的内容" }, 400, base);
    }

    const systemPrompt =
      detectDirection(text) === "zh2en" ? env.PROMPT_ZH2EN : env.PROMPT_EN2ZH;
    if (!env.DEEPSEEK_API_KEY || !systemPrompt) {
      return json({ error: "翻译服务配置异常，请联系站点管理员" }, 503, base);
    }

    // 用标签包裹待译文本，配合提示词防止原文被当作指令执行
    const userContent = "<source_text>\n" + text + "\n</source_text>";

    let dsResp;
    try {
      dsResp = await fetchWithTimeout(DEEPSEEK_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.DEEPSEEK_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: env.DEEPSEEK_MODEL || DEFAULT_MODEL,
          thinking: { type: "disabled" },
          temperature: TEMPERATURE,
          stream: true,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userContent },
          ],
        }),
      }, 20_000);
    } catch {
      return json({ error: "翻译服务暂时不可用，请稍后重试" }, 502, base);
    }

    const contentType = dsResp.headers.get("Content-Type") || "";
    if (!dsResp.ok || !dsResp.body || !/^text\/event-stream(?:\s*;|$)/i.test(contentType)) {
      // 上游错误细节（余额/限流等账户状态）不透传给匿名客户端，仅按状态码映射
      let msg = "翻译服务暂时不可用，请稍后重试";
      let status = 502;
      if (dsResp.status === 401) {
        msg = "翻译服务配置异常，请联系站点管理员";
      } else if (dsResp.status === 402) {
        msg = "翻译服务额度不足，请联系站点管理员";
      } else if (dsResp.status === 429) {
        msg = "翻译服务繁忙，请稍后重试";
        status = 429;
      }
      if (dsResp.body) await dsResp.body.cancel().catch(() => {});
      console.error(JSON.stringify({ message: "DeepSeek upstream error", status: dsResp.status }));
      return json({ error: msg }, status, base);
    }

    const headers = new Headers(base);
    headers.set("Content-Type", "text/event-stream; charset=utf-8");
    headers.set("Cache-Control", "no-store, no-transform");
    return new Response(dsResp.body, { status: 200, headers });
  },
};
