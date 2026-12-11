using Workerd = import "/workerd/workerd.capnp";

# 与 worker/wrangler.jsonc 的 compatibility_date 同步。
const date :Text = "2026-09-01";
const config :Workerd.Config = (
  services = [
    (name = "tests", worker = (
      compatibilityDate = .date,
      modules = [(name = "integration.mjs", esModule = embed "integration.mjs")],
      bindings = [(name = "TARGET", service = "flashtrans")]
    )),
    (name = "flashtrans", worker = (
      compatibilityDate = .date,
      modules = [(name = "worker.js", esModule = embed "../../worker/worker.js")],
      bindings = [
        (name = "DEEPSEEK_API_KEY", text = "test-translation"),
        (name = "DOUBAO_API_KEY", text = "test-asr"),
        (name = "PROMPT_ZH2EN", text = "test-zh2en"),
        (name = "PROMPT_EN2ZH", text = "test-en2zh")
      ],
      globalOutbound = "upstream"
    )),
    (name = "upstream", worker = (
      compatibilityDate = .date,
      modules = [(name = "upstream.mjs", esModule = embed "upstream.mjs")]
    )),
    # 测试服务也不能向外部网络发请求。
    (name = "internet", network = (allow = []))
  ]
);
