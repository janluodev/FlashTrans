import assert from "node:assert/strict";

const origin = "http://localhost:8000";

export const translation = {
  async test(ctrl, env) {
    const response = await env.TARGET.fetch("http://localhost/", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "你好！" }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
    assert.match(response.headers.get("Content-Type"), /^text\/event-stream/);
    const events = (await response.text()).trim().split("\n\n");
    assert.equal(events.pop(), "data: [DONE]");
    const deltas = events.map((line) => JSON.parse(line.slice(6)).choices[0].delta.content);
    assert.deepEqual(deltas, ["Hi", "!"]);
  },
};

async function record(open, frames) {
  const response = await open();
  assert.equal(response.status, 101);
  const ws = response.webSocket;
  const messages = [];
  let timer;
  const closed = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Error("ASR 连接未按时关闭")), 4_000);
    ws.addEventListener("message", (event) => { messages.push(event.data); });
    ws.addEventListener("close", (event) => resolve(event.code));
    ws.addEventListener("error", () => reject(Error("ASR 连接异常")));
  });
  try {
    ws.accept();
    const concurrent = await open();
    assert.equal(concurrent.status, 429);
    await concurrent.text();
    for (const frame of frames) ws.send(frame);
    assert.equal(await closed, 1000);
    return messages.map((msg) => JSON.parse(msg));
  } finally {
    clearTimeout(timer);
    ws.close(1000);
  }
}

export const speech = {
  async test(ctrl, env) {
    const open = () => env.TARGET.fetch("http://localhost/asr", {
      headers: { Origin: origin, Upgrade: "websocket" },
    });
    const stop = JSON.stringify({ type: "stop" });
    const frames = [new ArrayBuffer(6400), new ArrayBuffer(160), stop];
    const expected = [
      { text: "你", definite: false, duration: 200, final: false },
      { text: "你好", definite: true, duration: 205, final: true },
    ];
    assert.deepEqual(await record(open, frames), expected);
    const invalid = await record(open, [new ArrayBuffer(31)]);
    assert.equal(invalid.length, 1);
    assert.match(invalid[0].error, /音频/);
    // 上次出错后可重新连接。重复 stop 和迟到的音频都应被忽略。
    assert.deepEqual(await record(open, [...frames, stop, new ArrayBuffer(32)]), expected);
  },
};
