// Run the actual page script in isolation. No browser permissions or external calls.
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");

function element() {
  const handlers = new Map();
  const classes = new Set();
  return {
    value: "", textContent: "", disabled: false, readOnly: false,
    get firstChild() { return { appendData: text => { this.textContent += text; } }; },
    set innerHTML(html) { this.textContent = html.replace(/<[^>]*>/g, ""); },
    addEventListener(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
    emit(name, props) {
      const event = { target: this, preventDefault() {}, ...props };
      for (const fn of handlers.get(name) || []) fn(event);
    },
    classList: {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    },
    setAttribute(name, value) { this[name] = String(value); },
    removeAttribute(name) { delete this[name]; },
    focus() {}, setPointerCapture() {},
  };
}

export function createApp(overrides = {}) {
  const elements = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(m => [m[1], element()]));
  elements.output.textContent = "译文将在此显示";
  const document = { ...element(), getElementById: id => elements[id], hidden: false, hasFocus: () => true };
  const requests = [];
  let now = 0, id = 0;
  const timers = new Map();
  function schedule(fn, delay = 0, repeat = false) {
    timers.set(++id, { fn, at: now + delay, repeat: repeat && delay });
    return id;
  }
  const clear = key => timers.delete(key);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  async function tick(ms = 0) {
    const end = now + ms;
    await flush();
    for (;;) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      const [key, timer] = next;
      now = timer.at;
      if (timer.repeat) timer.at += timer.repeat;
      else clear(key);
      timer.fn();
      await flush();
    }
    now = end;
  }
  const context = createContext({
    ...element(), document, navigator: {}, location: new URL("https://example.test/"),
    console, TextDecoder, TextEncoder, AbortController, URL, Uint8Array, Float32Array, Int16Array,
    Date: class extends Date { static now() { return now; } },
    setTimeout: schedule, setInterval: (fn, ms) => schedule(fn, ms, true),
    clearTimeout: clear, clearInterval: clear,
    async fetch(url, options) {
      requests.push(JSON.parse(options.body));
      return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n',
        { headers: { "Content-Type": "text/event-stream" } });
    },
    ...overrides,
  });
  context.window = context;
  runInContext(app, context, { filename: new URL("../app.js", import.meta.url).href });
  return { elements, document, window: context, context, tick, requests };
}
