# FlashTrans · 中英互译

[在线使用 FlashTrans](https://flashtrans.xyz/)

输入中文或英文，单击翻译按钮或按 `Ctrl / ⌘ + Enter`。按住按钮 0.5 秒可以说话，松手后自动翻译最终识别结果。

![FlashTrans 桌面布局示意](docs/screenshot.png)

## 使用说明

- 桌面端左侧输入、右侧显示译文。移动端上方显示译文、下方输入。两端均支持复制、粘贴和清空。
- 按汉字和英文字母的比例判断方向。汉字占比超过 30% 时译为英文。没有可识别字母或汉字时，界面显示“自动检测”，服务端默认译为中文。
- 单次最多提交 8000 个 UTF-16 代码单元，提交前去除首尾空白。页面保留超长原文并提示分段。修改或清空原文会取消进行中的请求。
- 译文流中断时，已收到的内容会标注“译文不完整”。连续 20 秒没有新增译文会超时。
- 首次录音需要允许浏览器访问麦克风。短按不会请求麦克风或开启语音连接。授权返回时若页面仍在后台，需回到页面重新长按。松手立即释放麦克风。
- 识别文本替换原文时会隐藏旧译文，取消录音可恢复原文和译文。断线、提前结束或没有最终结果时，已识别的文本可以手动编辑，不会自动送译。
- 安装为 PWA 后，断网时可打开已缓存的页面。翻译和语音识别都需要联网。

## 项目结构

| 位置 | 用途 |
| --- | --- |
| `index.html`、`style.css`、`app.js` | GitHub Pages 静态页面，无构建步骤和前端运行时依赖 |
| `recorder-worklet.js` | 提取单声道样本，交给页面重采样为 16 kHz PCM16 |
| `sw.js`、`manifest.json`、`icons/` | 页面缓存、安装清单和图标 |
| `worker/worker.js` | Cloudflare Worker 代理，生产域名为 `api.flashtrans.xyz` |
| `tests/` | 页面逻辑、Worker、PWA、workerd 集成与 Playwright 浏览器测试 |

### 接口和配额

Worker 只处理下列两个路径。其他路径返回 404，不扣减配额，也不调用上游服务。

- `POST /` 接收 JSON 对象 `{"text":"你好"}`。请求体最大 65536 字节。为兼容旧客户端，直接请求 API 的超长输入仍截断至 8000 个 UTF-16 代码单元，并避免切开代理对。Worker 按翻译方向选择提示词，透传 DeepSeek SSE，结束标记为 `data: [DONE]`。同一 IP 每分钟 20 次、每 24 小时 200 次。
- `WSS /asr` 接收 16 kHz、16 位、单声道 PCM。每个二进制帧最多 6400 字节，结束时发送 `{"type":"stop"}`。Worker 与豆包流式语音识别服务交换二进制帧，向页面返回识别文本。每 IP 同时 1 个会话，录音最多 60 秒，收尾额外等待最多 5 秒。每 24 小时 1800 秒，按连接时间和 PCM 时长中的较大值向上取整扣减配额，单次计入配额的时长不超过当次录音上限。
- 页面为麦克风授权、录音初始化和连接建立合计预留 15 秒。若已开始录音但松手时仍在连接，页面会暂存音频，连上后按顺序发送。发出 `stop` 或收到服务端到时通知后，页面另等最多 8 秒接收最终结果。
- 以上配额按 Worker 实例在内存中计数，时间窗口自第一次请求起算。实例重启或流量分散到多个实例时，计数可能不完整。Origin 白名单用于限制浏览器来源，仍兼容无 Origin 的客户端。若运营需要严格的全局预算，应另行配置跨实例计数和服务商费用上限。
- Service Worker 只缓存页面静态资源。原文和语音会分别发送到翻译或语音服务。不要将真实输入、音频、密钥或提示词写入测试样例和日志。

## 本地开发

推荐 Node.js 24。根目录的 npm 依赖只供浏览器测试使用，Worker 依赖单独安装。

1. 在项目根目录运行 `npm ci --prefix worker`。
2. 需要真实联调时，在 `worker/.dev.vars` 中填写下表中的密钥和提示词，每行使用 `名称="值"`。这些文件已被 Git 忽略。联调会调用第三方服务并可能产生费用，自动化测试使用本地模拟服务。
3. 在两个终端分别启动 Worker 和页面。

```sh
# 终端一，在仓库根目录执行
cd worker
npx wrangler dev --ip 127.0.0.1 --port 8787

# 终端二，在仓库根目录执行，仅绑定本机
python3 -m http.server 8000 --bind 127.0.0.1
```

打开 [本地页面](http://127.0.0.1:8000/)。页面在 `http://localhost:8000` 和 `http://127.0.0.1:8000` 下连接本地 Worker，其他来源默认连接生产 API。不要公开托管包含本地配置的开发目录。

| 配置项 | 用途 |
| --- | --- |
| `DEEPSEEK_API_KEY` | DeepSeek 鉴权，翻译必需 |
| `PROMPT_ZH2EN`、`PROMPT_EN2ZH` | 中译英和英译中系统提示词，对应方向必需 |
| `DOUBAO_API_KEY` | 火山引擎鉴权，语音必需 |
| `DEEPSEEK_MODEL` | 可选，默认 `deepseek-flash`。请求显式关闭思考模式，参见 [DeepSeek 模型说明](https://api-docs.deepseek.com/quick_start/pricing/) |
| `ASR_RESOURCE_ID` | 在 `worker/wrangler.jsonc` 中配置，默认 `volc.seedasr.sauc.duration` |

## 测试与发布前检查

在仓库根目录运行。测试不需要真实凭证。

```sh
npm test                        # Node 内置测试，无需先安装依赖
npm run coverage                # 统计四个生产脚本的测试覆盖率
npm ci --prefix worker          # 首次运行或锁文件变化后安装
npm run test:worker             # workerd 真运行时，出站请求仅路由到本地模拟服务
npm --prefix worker run check   # Wrangler 本地打包预演，不发布

npm ci                          # 安装锁定版本的 Playwright
npm run browsers -- chromium webkit
npm run test:browser            # 桌面 Chromium 和移动视口 WebKit
```

浏览器测试按需单独运行 `npm run test:chromium` 或 `npm run test:webkit`。它们使用本地文件模拟站点和翻译流，拦截麦克风请求，无需启动 HTTP 服务。GitHub Actions 在推送到 `main` 或 `release/**` 分支、创建或更新拉取请求及手动触发时执行检查。两种浏览器独立运行，任一失败时仍会保留另一项结果。工作流不部署项目。

### macOS 上 Playwright 意外退出

- 先在根目录运行 `npx playwright --version` 和 `npm run browsers -- --dry-run chromium webkit` 核对版本与预期路径。缺少浏览器时再运行安装命令。
- 若启动时出现 `bootstrap_check_in ... Permission denied`，或 WebKit 在 `_RegisterApplication` 阶段收到 `SIGABRT`，浏览器尚未加载项目页面。在 macOS 上检测到 `CODEX_SANDBOX_NETWORK_DISABLED=1` 时，项目测试脚本在加载 Playwright 前退出。退出码 2 表示浏览器测试未运行。直接调用 Playwright 不经过这项检查。
- 受限会话中可运行 `npm test`、`npm run test:worker` 和 `npm --prefix worker run check`。请在普通终端或 CI 中运行 `npm run test:browser` 验证实际的浏览器行为。
- 在系统崩溃对话框中选择“忽略”。直接重新打开缓存中的 `Playwright.app` 可能无法加载对应的 WebKit 框架。请使用项目测试命令启动。

## 部署

1. 核对 `worker/wrangler.jsonc` 中的自定义域名、`app.js` 中的生产 API 地址和 Worker 的 Origin 白名单。如改动静态资源，更新页面或 worklet 引用的版本号，新增资源需同步到 `sw.js`。变更缓存策略时递增缓存版本。
2. 在 `worker/` 下执行 `npx wrangler login`。首次发布使用 `npx wrangler deploy`，然后通过 `npx wrangler secret put 名称` 逐项注入四个必需的机密值。已有环境用 `npx wrangler secret list` 核对四个机密名称，使用 `npx wrangler deploy --keep-vars` 保留控制台中单独配置的变量。可在 `release/` 分支先完成两种浏览器的测试，再发布 Worker 和前端。
3. GitHub Pages 选择 main 分支的根目录作为来源，保留 `CNAME`。推送 main 会触发页面发布，Worker 需单独部署。
4. 发布后分别验证中译英、英译中、长按后松手、拒绝麦克风权限和断网重开页面。检查浏览器的麦克风使用指示是否在松手后消失。

## License

MIT
