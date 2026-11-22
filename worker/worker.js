/**
 * FlashTrans API 代理 Worker
 * - 密钥与翻译提示词均以 Cloudflare Secrets 注入，源码中不含任何明文机密
 * - 按 IP 限流 + 输入截断 + Origin 校验，防止端点被滥用
 */

const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";
const MODEL = "deepseek-chat";
const TEMPERATURE = 0.8;

const MAX_TEXT_LEN = 8000; // 单次输入上限（字符）
const MAX_BODY_LEN = 65536; // 请求体上限（字节）
const RATE_PER_MIN = 20; // 每 IP 每分钟上限
const RATE_PER_DAY = 200; // 每 IP 每天上限

const ALLOWED_ORIGINS = [
  "https://swyu22.github.io",
  "https://www.flashtrans.xyz",
  "https://flashtrans.xyz",
  "http://www.flashtrans.xyz",
  "http://flashtrans.xyz",
  "http://localhost:8000",
  "http://127.0.0.1:8000",
];

// 每实例内存计数器（多实例下为近似限流，足够挡住常规滥用）
const rateMap = new Map();

function checkRate(ip) {
  const now = Date.now();
  let rec = rateMap.get(ip);
  if (rec && now - rec.dayStart > 86_400_000) {
    rateMap.delete(ip); // 惰性淘汰过期记录
    rec = undefined;
  }
  if (!rec) {
    rec = { minStart: now, minCount: 0, dayStart: now, dayCount: 0 };
    rateMap.set(ip, rec);
  }
  if (now - rec.minStart > 60_000) {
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
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  if (ALLOWED_ORIGINS.includes(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
  }
  return h;
}

function json(data, status, base) {
  const headers = new Headers(base);
  headers.set("Content-Type", "application/json; charset=utf-8");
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
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/* ---------------- 豆包流式 ASR 代理（/asr） ----------------
 * 浏览器发裸 PCM（16k/16bit/单声道）+ JSON 控制消息；
 * Worker 负责火山鉴权、二进制帧编解码（无压缩）、配额与收尾时序。
 */
const ASR_URL = "https://openspeech.bytedance.com/api/v3/sauc/bigmodel_async";
const ASR_MAX_SESSION_MS = 60_000; // 单会话硬顶 60s
const ASR_MAX_AUDIO_FRAME_BYTES = 6400; // 与前端 200ms PCM 包一致
const ASR_DAILY_SECONDS = 1_800; // 每 IP 每日 30 分钟

// ip -> { active, dayStart, daySeconds }（内存近似计数）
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
  if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") {
    return json({ error: "Expected WebSocket" }, 426, base);
  }
  if (origin && !ALLOWED_ORIGINS.includes(origin)) {
    return json({ error: "Forbidden origin" }, 403, base);
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const now = Date.now();
  let rec = asrMap.get(ip);
  if (rec && !rec.active && now - rec.dayStart > 86_400_000) {
    asrMap.delete(ip); // 惰性淘汰
    rec = undefined;
  }
  if (!rec) {
    rec = { active: false, dayStart: now, daySeconds: 0 };
    asrMap.set(ip, rec);
  }
  if (now - rec.dayStart > 86_400_000) {
    rec.dayStart = now;
    rec.daySeconds = 0;
  }
  if (rec.active) {
    return json({ error: "已有进行中的语音会话，请稍后再试" }, 429, base);
  }
  if (rec.daySeconds >= ASR_DAILY_SECONDS) {
    return json({ error: "今日语音额度已用完，请明天再试" }, 429, base);
  }
  // 立即占位，消除并发 upgrade 的 TOCTOU 竞态
  rec.active = true;

  // 出站连接火山（鉴权头只在服务端出现）
  let vsResp;
  try {
    vsResp = await fetch(ASR_URL, {
      headers: {
        Upgrade: "websocket",
        "X-Api-Key": env.DOUBAO_API_KEY,
        "X-Api-Resource-Id": env.ASR_RESOURCE_ID || "volc.seedasr.sauc.duration",
        "X-Api-Connect-Id": crypto.randomUUID(),
        "X-Api-Request-Id": crypto.randomUUID(),
        "X-Api-Sequence": "-1",
      },
    });
  } catch {
    rec.active = false;
    return json({ error: "语音识别服务暂不可用，请稍后重试" }, 502, base);
  }
  const volcano = vsResp.webSocket;
  if (!volcano) {
    rec.active = false;
    return json({ error: "语音识别服务握手失败" }, 502, base);
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];

  const startedAt = Date.now();
  let ended = false;
  let finishing = false;
  let audioFrames = 0;
  let audioBytes = 0;
  // 发送串行链：保证音频帧严格按到达顺序先于末包帧发出
  //（入站 Blob 的 arrayBuffer() 转换是异步的，文本 stop 若不排队会插队）
  let sendChain = Promise.resolve();

  const end = () => {
    if (ended) return;
    ended = true;
    rec.active = false;
    rec.daySeconds += Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    clearTimeout(hardTimer);
    try { volcano.close(1000); } catch { /* 已关闭 */ }
    try { server.close(1000); } catch { /* 已关闭 */ }
  };

  const sendClient = (obj) => {
    try { server.send(JSON.stringify(obj)); } catch { /* 已关闭 */ }
  };

  const finish = () => {
    if (finishing || ended) return;
    finishing = true;
    try { volcano.send(asrFrame(0x22, 0x00, new Uint8Array(0))); } catch { /* 已关闭 */ }
    setTimeout(end, 5_000); // 兜底：正常路径在收到最终包后 end()
  };

  // 60s 硬顶：通知前端后立即进入收尾（排队在在途音频之后）
  const hardTimer = setTimeout(() => {
    sendChain = sendChain.then(() => {
      sendClient({ type: "timeout" });
      finish();
    });
  }, ASR_MAX_SESSION_MS);

  // 先挂火山侧监听，再 accept/send，避免竞态丢帧
  volcano.addEventListener("message", async (e) => {
    if (ended) return;
    let data = e.data;
    if (typeof data === "string") return;
    // workerd 新版运行时二进制帧以 Blob 投递（workerd#6615），需转 ArrayBuffer
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      try {
        data = await data.arrayBuffer();
      } catch {
        return;
      }
      if (ended) return;
    }
    const pl = new Uint8Array(data);
    if (pl.length < 8) return;
    const mtype = pl[1] >> 4;
    const flags = pl[1] & 0x0f;
    const view = new DataView(pl.buffer, pl.byteOffset, pl.byteLength);
    let off = (pl[0] & 0x0f) * 4;
    if (mtype === 0b1001) {
      if (flags & 0b01) off += 4; // sequence 字段条件存在
      if (off + 4 > pl.length) {
        sendClient({ error: "识别服务返回了异常数据包" });
        end();
        return;
      }
      const psize = view.getUint32(off);
      off += 4;
      if (off + psize > pl.length) {
        sendClient({ error: "识别服务返回了异常数据包" });
        end();
        return;
      }
      let payload = {};
      try {
        payload = JSON.parse(new TextDecoder().decode(pl.subarray(off, off + psize)));
      } catch { /* 忽略损坏包 */ }
      const result = payload.result || {};
      const utt = result.utterances || [];
      // 末包语义由 bit 0b0010 表达（带不带负 sequence 都算）
      const isFinal = (flags & 0b0010) !== 0;
      sendClient({
        text: result.text || "",
        definite: utt.length ? !!utt[utt.length - 1].definite : false,
        duration: (payload.audio_info && payload.audio_info.duration) || 0,
        final: isFinal,
      });
      if (isFinal) end();
    } else if (mtype === 0b1111) {
      if (off + 8 > pl.length) {
        sendClient({ error: "识别服务返回了异常数据包" });
        end();
        return;
      }
      const code = view.getUint32(off);
      const esize = view.getUint32(off + 4);
      const msg = new TextDecoder().decode(pl.subarray(off + 8, off + 8 + esize));
      sendClient({ error: "语音识别错误（" + code + "）：" + msg });
      end();
    }
  });
  volcano.addEventListener("close", (e) => {
    if (!ended) {
      sendClient({
        error:
          "识别服务连接已关闭（code " +
          (e && e.code) +
          "）：" +
          ((e && e.reason) || "无原因"),
      });
      end();
    }
  });
  volcano.addEventListener("error", () => {
    sendClient({ error: "识别服务连接异常" });
    end();
  });

  volcano.accept();
  server.accept();

  // 首包：识别参数（无压缩 JSON）
  const initPayload = new TextEncoder().encode(
    JSON.stringify({
      user: { uid: "flashtrans-web" },
      audio: { format: "pcm", rate: 16000, bits: 16, channel: 1 },
      request: { model_name: "bigmodel", enable_itn: true, enable_punc: true },
    })
  );
  try {
    volcano.send(asrFrame(0x10, 0x10, initPayload));
  } catch {
    end();
    return json({ error: "语音识别服务初始化失败" }, 502, base);
  }

  // 浏览器 -> 火山
  server.addEventListener("message", (e) => {
    if (ended) return;
    const data = e.data;
    if (typeof data === "string") {
      let msg = null;
      try { msg = JSON.parse(data); } catch { /* 非 JSON 忽略 */ }
      // stop 也排队，保证排在所有在途音频帧之后
      if (msg && msg.type === "stop") {
        sendChain = sendChain.then(() => finish());
      }
      return;
    }
    // 入站二进制帧同样可能以 Blob 投递（workerd#6615），需转 ArrayBuffer
    const buf = data;
    sendChain = sendChain.then(async () => {
      if (ended) return;
      let raw = buf;
      if (typeof Blob !== "undefined" && raw instanceof Blob) {
        try {
          raw = await raw.arrayBuffer();
        } catch {
          return;
        }
        if (ended) return;
      }
      if (raw.byteLength === 0 || raw.byteLength > ASR_MAX_AUDIO_FRAME_BYTES || raw.byteLength % 2 !== 0) {
        sendClient({ error: "音频数据格式或大小异常" });
        end();
        return;
      }
      try {
        const f = asrFrame(0x20, 0x00, new Uint8Array(raw));
        volcano.send(f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength));
        audioFrames += 1;
        audioBytes += raw.byteLength;
      } catch {
        end();
      }
    });
  });
  server.addEventListener("close", end);
  server.addEventListener("error", end);

  return new Response(null, { status: 101, webSocket: client });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const base = corsHeaders(origin);

    if (new URL(request.url).pathname === "/asr") {
      return handleAsr(request, env, origin);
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
    if (!text.trim()) {
      return json({ error: "请输入要翻译的内容" }, 400, base);
    }
    if (text.length > MAX_TEXT_LEN) {
      text = text.slice(0, MAX_TEXT_LEN);
    }

    const systemPrompt =
      detectDirection(text) === "zh2en" ? env.PROMPT_ZH2EN : env.PROMPT_EN2ZH;

    // 用标签包裹待译文本，配合提示词防止原文被当作指令执行
    const userContent = "<source_text>\n" + text + "\n</source_text>";

    let dsResp;
    try {
      dsResp = await fetch(DEEPSEEK_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.DEEPSEEK_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: MODEL,
          temperature: TEMPERATURE,
          stream: true,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userContent },
          ],
        }),
      });
    } catch {
      return json({ error: "翻译服务暂时不可用，请稍后重试" }, 502, base);
    }

    if (!dsResp.ok) {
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
    headers.set("Cache-Control", "no-cache");
    return new Response(dsResp.body, { status: 200, headers });
  },
};
