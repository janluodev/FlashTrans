// 只在本地处理与真实上游格式一致的 Fetch 和 WebSocket 请求。
const encoder = new TextEncoder();

async function translate(request) {
  const body = await request.json();
  if (request.headers.get("Authorization") !== "Bearer test-translation" ||
      body.messages[0].content !== "test-zh2en" || !body.messages[1].content.includes("你好！") ||
      !body.stream || body.thinking.type !== "disabled") {
    return new Response(null, { status: 400 });
  }

  const stream = new ReadableStream({
    start(controller) {
      for (const content of ["Hi", "!"]) {
        const json = JSON.stringify({ choices: [{ delta: { content } }] });
        controller.enqueue(encoder.encode("data: " + json + "\n\n"));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

// 头部、带符号的 sequence、负载长度、JSON 正文。
function result(text, final, duration) {
  const payload = encoder.encode(JSON.stringify({
    result: { text, utterances: [{ definite: final }] },
    audio_info: { duration },
  }));
  const frame = new Uint8Array(12 + payload.length);
  frame.set([0x11, final ? 0x93 : 0x91, 0x10, 0]);
  const view = new DataView(frame.buffer);
  view.setInt32(4, final ? -1 : 1);
  view.setUint32(8, payload.length);
  frame.set(payload, 12);
  return frame;
}

function recognize(request) {
  if (request.headers.get("X-Api-Key") !== "test-asr" ||
      request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response(null, { status: 401 });
  }

  const [client, peer] = Object.values(new WebSocketPair());
  const frames = [];
  peer.binaryType = "arraybuffer";
  peer.addEventListener("message", ({ data }) => {
    const view = new DataView(data);
    const type = view.getUint8(1);
    const size = view.getUint32(4);
    if (view.getUint8(0) !== 0x11 || size + 8 !== data.byteLength) return peer.close(1002);
    if (!frames.length) {
      if (type !== 0x10) return peer.close(1002);
      const init = JSON.parse(new TextDecoder().decode(data.slice(8)));
      if (init.audio.rate !== 16000 || init.audio.bits !== 16 || init.audio.channel !== 1) {
        return peer.close(1002);
      }
    }
    frames.push([type, size]);
    if (type === 0x20 && frames.length === 2) peer.send(result("你", false, 200));
    if (type === 0x22) {
      // 模拟上游等待最终结果的窗口，检查 stop 后是否还收到多余音频。
      setTimeout(() => {
        const expected = [[0x20, 6400], [0x20, 160], [0x22, 0]];
        const ok = JSON.stringify(frames.slice(1)) === JSON.stringify(expected);
        peer.send(result(ok ? "你好" : "帧顺序异常 " + JSON.stringify(frames), true, 205));
        peer.close(1000);
      }, 30);
    }
  });
  peer.accept();
  return new Response(null, { status: 101, webSocket: client });
}

export default {
  fetch(request) {
    switch (request.url) {
      case "https://api.deepseek.com/chat/completions":
        return translate(request);
      case "https://openspeech.bytedance.com/api/v3/sauc/bigmodel_async":
        return recognize(request);
      default:
        throw Error("意外的出站请求 " + request.url);
    }
  },
};
