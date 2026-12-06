# 历史坑点归档 01：Pi SDK 集成

> 返回主索引：[../PITFALLS.md](../PITFALLS.md)

## 二、pi SDK 集成

### 研究 skill 路由与开发态资源同步（2026-10-07）

研究 skill 有两层边界：`scripts/sync-research-skills.py` 按锁定清单把允许分发的
SKILL.md 同步到 `packages/desktop/resources/research-skills`，发布脚本会强制校验这些
回执；`CapabilityRuntime` 再按当前用户消息识别能力和研究阶段，只把选中的 skill
放进本轮模型上下文。开发态的 `npm run build` 和 `npm run dev` 不会下载外部 skill 包，
因此资源目录为空时，发布清单里存在的 scientific/nature skill 也不会出现在 dev 会话，
trace 的 `skills: []` 只说明本轮没有可见 skill，不能反推发布包缺 skill。先运行
`npm run skills:sync -- --sources nature scientific`（或使用已校验缓存的 `--offline`），
再测开发态路由。

路由不能只依赖“研究/论文”这类宽词。基因、蛋白、序列、联配、结构域、NCBI、FASTA
等生信术语需要命中 `bioinformatics` 阶段；否则能力和阶段都会是空集，即使 `bio_db`
已经注册，模型也可能自行生成无超时保护的远程脚本。阶段应优先选择已安装的
`scikit-bio`/`waypoint-bio`，缺包时明确报告 unavailable stage，不得假装 skill 已加载。

### Cloud Code Assist ClientMetadata 枚举（2026-10-07）

症状：Google Antigravity OAuth 回调和 token exchange 都成功，但项目发现的
`loadCodeAssist` 请求返回 400 `INVALID_ARGUMENT`。

原因：`MACOS`/`WINDOWS`/`LINUX` 不是协议的有效平台枚举。另一个误区是把
Gemini CLI 的公开类型表当作完整协议：本机 Antigravity 2.19.1 的 descriptor
明确包含 `ANTIGRAVITY=9`，使用 `IDE_UNSPECIFIED` 会被视为另一种客户端，
真实登录返回了 403 `UNSUPPORTED_CLIENT`。

发现、开通、模型目录、聊天请求统一使用 Antigravity metadata（`ideType=9`、
`pluginType=2`，平台按 descriptor 的 Darwin/Linux/Windows 与架构映射到 1–5），
请求体和请求头共用同一个值。平台名和编号以本机官方客户端 descriptor 为准，
不要从过期第三方片段推断，也不要混用 Gemini CLI 与 Antigravity 的标识。

诊断：先确认 loopback OAuth 回调页面显示完成，再只查看脱敏后的 UI 错误卡；
不要打印授权 URL、code、access token 或响应正文。

### 权限注入点：`session.bindExtensions({ uiContext, mode: "tui" })`（不是 `createAgentSession` 选项）

`session/ui-context.ts` 的 `makeUiContext` 已有全量 no-op 实现（约 25 个成员）——只改 `confirm`，别重写。

### `Model`/`ThinkingLevel` 类型来自 `@earendil-works/pi-ai`（coding-agent 不 re-export）

### Google Vertex 只接受 ADC/服务账号认证（2026-09-05 实测）

症状：Google Vertex AI 在 UI「编辑」填 Key 后显示已配置，但请求必 401 `"API keys are not supported by this API. Expected OAuth2 access token..."`（`aiplatform.googleapis.com` 的 `PredictionService.StreamGenerateContent`），对照组 Gemini API（`google` provider）同样假 key 是 400 `"API key not valid"`——即 Gemini 端点支持 API key、Vertex 端点明确拒绝。

事实：Vertex 可用的认证 = OAuth2 类（ADC / 服务账号），需 project + location + 凭据文件，且三者当前只经 `auth.json` 的 `env` 字段（CLI `/login` 交互产生，`ModelRuntime.login(providerId, "api_key", ...)` 的 `AuthInteraction`）或进程环境变量（GUI 从 Finder 启动读不到 shell env）。

已修（2026-09-05）：`LoginService` 放宽为支持 api_key 交互登录，`login.ts` 的 `filterAuthSelectOptions` 对 `google-vertex` 剔除必败的 `api-key` 选项；ProviderRow 对 `apiKeyLogin` 标记的内置 provider 显示「登录」入口。复现/验证脚本：`scripts/verify-vertex-auth.mts`（401 事实）与 `scripts/verify-vertex-login.mts`（ADC 交互落盘→configured）。

补充坑：**「已配置」徽章 = auth.json 有条目，不等于凭证真正可用**（pi CodingAgent `getProviderAuthStatus` 的 `storedProviders` 优先判定，不 resolve；CLI 同语义）。Vertex 输错凭据文件路径时列表仍显示「已配置」，发请求才失败——引导用户用「测试」按钮真实验证。

### 知识发布门禁把 LLM 失败误报成知识检查失败（2026-09-14）

症状：Windows 安装包读到了 `~/.pi/agent` 的本地 provider，但对话立刻返回「【知识库检查未通过】本轮的最终回答尚未完成发布（interrupted）」。会话 jsonl 里 `usage` 全 0、`stopReason:"error"`，真实 `errorMessage` 被换成「请求出错；未经检查的回答没有发布。」

原因：桌面端始终设置 `DRONE_KNOWLEDGE_DIR`，`publication.mjs` 把 `stopReason` 为 `error`/`aborted`/`length`/`pending` 一律当成知识检查 `interrupted`，并剥掉 provider 错误。两条常见失败都会撞上这条：

1. 会话落到未配置的 Pi 默认模型（`auth.json` 里没有对应 key）
2. 已配置的自定义网关返回 502/503（`Upstream service temporarily unavailable`）

错误卡系统本来会展示 `errorMessage`，但门禁先把它盖掉了。

已修：`stopReason=error` 不再发布知识检查文案；正文留空，保留脱敏后的 `errorMessage` 给 LLM 错误卡。`aborted`/`length`/`pending` 仍走 interrupted。

诊断：`~/.pi/agent/sessions/*/traces/trace-*.jsonl` 看 `message_start` 的 `provider`/`model`/`stopReason`；用同一 `auth.json`/`models.json` 对 SDK `streamSimple` 打一次即可拿到被盖掉的原文。

### 扩展命令里嵌套 await sendUserMessage 会占住 sending（2026-09-14）

症状：输入 `/obsidian-setup`（或同类扩展斜杠命令），弹出 Vault 路径问答后，再在输入框打字/回车，界面像卡死：发不出去，停止钮也常被输入内容顶掉。

原因：SDK 对扩展命令是 `await handler()` 之后才 `preflightResult(true)`。`/obsidian-setup` 在 handler 里直接 `sendUserMessage(..., { expandPromptTemplates: true })`，而这条消息以 `/skill:research-vault` 开头，会再嵌套一整轮 `session.prompt()` / `_runAgentPrompt`。桌面端 `sending` 一直为 true，直到整轮模型结束；输入框看起来像冻住。

已修：setup 问答结束后用 `setTimeout(0)` 再交接模型回合，让斜杠命令 IPC 先返回；问答弹窗打开时把焦点收进对话框，sending 期间禁用 composer textarea。

`Model` 有 `name` 无 `label`；`model.provider` 是字符串。

### 无凭证时 `getAvailable()` 返回 `[]` —— 不能当可靠的模型列表

`runtime.getModel(provider, id)` 始终可用。

### `runtime.refresh()` 不传参时 `allowNetwork` 缺省为 true（除非 `PI_OFFLINE`）

会向 pi.dev 拉全部 provider 的远程模型目录，且 `fetchWithRetry` 无内置超时，网络不可达时一直挂（设置页曾因此永久 Loading）。`SettingsService.listProviders` 默认显式 `allowNetwork:false` 走本地，仅用户点刷新才 `forceNetwork`（`force:true` + 15s 超时兜底）。

### `createAgentSession({ tools: [...] })` 传数组 = 允许清单

数组外的工具（含扩展 `registerTool` 注册的）会被 `isAllowedTool` 整个过滤掉（sdk.js `_refreshToolRegistry`）——扩展工具要生效必须不传 tools（undefined，桌面正式路径）或把工具名列进数组；冒烟/测试脚本极易踩（ACP 冒烟 V3 曾因此假阴性：模型明说「工具列表为 none」）。

### SSE 心跳必须是命名事件帧（`: ping` 注释不触发 EventSource 任何事件）（2026-08-28）

LAN observer 最初用 SSE 注释帧 `: ping` 做心跳——注释按规范不派发任何 JS 事件，客户端 **无法感知连接是否还活着**：移动端切网/锁屏后的半开 TCP 连接会僵到内核超时（可达十几分钟），页面既不来数据也不重连。且 onerror→「重连中」无迟滞，锁屏必杀连接的移动端常态让状态药丸反复跳。

修复（`lan/server.ts` + `lan-web/store.ts`）：心跳改命名事件 `event: ping`（`LanSseFrame` 联合加 ping 变体）；客户端任意帧刷新 `lastFrameAt`，超 `PING_MS*2.5` 无帧即主动断开重连（watchdog）；onerror 延迟 3s 才显示「重连中」（期间 EventSource 自动重连大概率已成功，防闪烁）；服务端下发 `retry: 1500` 加快自动重连；重连才重拉快照，首次连接跳过双拉。

### 流式增量帧不可重放：种子含 in-flight partial + healing 兜底 = 正文重复（2026-08-28）

LAN 页重连/中途进入时，快照种子经 `messagesToUIMessages` 重建——**SDK 的 in-flight partial assistant 消息就在 `session.messages` 里**（`agent.state.messages` 实时含流式中对象），种子含 partial 正文但无流式容器；后续 `text_delta` 是增量（reducer 累积语义），无容器时整体空转 → `applyFrame` 误标 `streamHealing` → ChatView 底部渲染 `view.assistantTail` 兜底气泡 → **同一段正文两份**（消息流一份 + 底部一份），直到 run 边界摘标记 + 立即重拉快照才恢复。用户观感：「正文重放拼到末尾，新事件来了又正常」。

修复：`streamHealing` 从 boolean 升级为「种子后新到 text_delta 字节数」计数器（`store-pure.ts`），兜底气泡只渲染 `assistantTail` 尾部新增后缀（`healingTailSuffix`）——种子已含的不重复，文字持续 live；标记加 `view.agentActive` 守卫（空闲会话的陈旧帧不标记/不触发边界重拉）；重种子时清空标记。**教训**：增量语义的帧不能靠重放/重种子恢复，必须给「已应用多少」一个显式边界（seq 或字节计数）。
