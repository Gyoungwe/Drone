# Pi 注入约定

> 仓库要求的一部分（T767，负责人 2026-12-03 定）。设计理念见 [AGENTS.md](../AGENTS.md)「设计理念」：除了前端，其他都是扩展包。基线 Pi SDK `1.9.0`。下文「出处」里的 `.md` 都在 `node_modules/@earendil-works/pi-coding-agent/docs/`；`types.d.ts` 指 `dist/core/extensions/types.d.ts`。扩展侧的配置、话题和条目格式见扩展仓 [纯 Pi extension 约定](https://github.com/Gyoungwe/drone-pi-extensions/blob/main/docs/PI-EXTENSION-CONVENTIONS.md)。

## 1. 能力地图：扩展、包和 skill 能注入什么

写新能力前先在这张表里找注入点。表里有的，就写成扩展，不进宿主。

| 注入点 | 怎么用 | 出处 |
|---|---|---|
| 注册工具 `pi.registerTool` | 加载期或运行期注册，运行期注册立即生效；同名覆盖内置工具 | extensions.md:1582-1625, 2222-2358；types.d.ts:478-523 |
| 工具提示贡献 | `promptSnippet` 进 `<tools>`，`promptGuidelines` 进 `<rules>`，只在工具启用时出现 | extensions.md:1588-1592, 2182-2186 |
| exposure 与 tool search | `direct`、`model-only`、`codemode`、`deferred`、`hidden`；`deferred` 由 `tool_search` 搜到才披露；`defaultActive:false` 加 `pi.setActiveTools` 做动态装载；`namespace` 分组；`annotations` 标只读和破坏性 | extensions.md:2651-2661, 2758-2788；settings.md:45-49 |
| 工具调用工具 | `ctx.executeTool`，同样经过 `tool_call` 和 `tool_result` | extensions.md:2790-2798 |
| 远程执行 | 内置工具的 operations 换成 SSH 或容器实现，`user_bash` 可换后端 | extensions.md:2391-2450, 1078-1108 |
| `before_agent_start` | 每次运行前：返回持久 `message`；按段改 `systemPromptOptions`（`sections`、`promptGuidelines`、`selectedTools`），保住缓存；必要时返回整份 `systemPrompt` | extensions.md:615-659 |
| `context` / `context_with_system` | 每次请求模型前增删改消息，不落盘；后者连系统消息一起改 | extensions.md:815-844 |
| `tool_call` | 执行前拦截（`block`、`terminate`）或原地改参数。权限闸门写在这里 | extensions.md:973-1013 |
| `tool_result` | 执行后链式改 `content`、`details`、`isError`、`usage` | extensions.md:1040-1074 |
| `turn_end` / `agent_before_settle` | 轮次边界追加条目，并要求续跑一次 | extensions.md:663-695, 715-750 |
| `agent_end` / `agent_settled` | `agent_end` 之后可能还有重试；只有 `agent_settled` 是最终空闲，通知只在这里发 | extensions.md:663-695 |
| `input` | 模板展开前改写（`transform`）或直接处理（`handled`），能区分终端、RPC、扩展来源 | extensions.md:1112-1160 |
| 会话生命周期 | `session_start`、`session_shutdown`、`session_before_switch`、`session_before_fork`、`session_tree`、`session_info_changed` | extensions.md:473-611 |
| 消息、模型、provider 层 | `message_end` 替换最终消息；`model_select`；`before_provider_headers`、`before_provider_request` 改请求；`after_provider_response`；`cache_warming_decision` | extensions.md:752-786, 846-969 |
| 系统提示 | `before_agent_start`；文件 `<agentDir>/APPEND_SYSTEM.md`、`SYSTEM.md`、`AGENTS.md`、项目 `.pi/APPEND_SYSTEM.md`；SDK `appendSystemPrompt` | configuration.md:18-47；resource-loader.d.ts:94, 131 |
| 每轮提醒 | `context` hook 追加隐藏消息；`pi.sendMessage` 的 `steer`、`followUp`、`nextTurn`，可带 `triggerTurn`；`agent_before_settle` 投递提醒再续跑 | extensions.md:642-655, 815-827, 1627-1649 |
| skill | 系统提示只放名字、描述、路径，正文按需读；`/skill:name` 强制加载；`disable-model-invocation` 只许显式调用；`resources_discover` 运行时追加目录 | skills.md:41-85；extensions.md:448-463 |
| 模板和命令 | `prompts/*.md` 变 `/name`，支持 `$1`、`$@`；`pi.registerCommand` 带补全 | prompt-templates.md:7-49；extensions.md:1737-1770 |
| `ctx.ui` | 对话框 `select`、`confirm`、`input`、`editor`（支持 `timeout`、`signal`）；非阻塞 `notify`、`setStatus`、`setWidget`、`setTitle`、`setEditorText`；仅终端 `custom`、`setFooter`、`setHeader`、`setWorking*` | extensions.md:2815-3058；types.d.ts:40-206 |
| `ctx.ui` 三种模式 | 终端由 Pi 渲染；RPC 变成 `extension_ui_request`，`custom()` 返回 undefined，`setWidget` 只收字符串数组；SDK 由宿主经 `session.bindExtensions({uiContext})` 渲染；`print`/`json` 下 `hasUI=false` | rpc-extension-ui.md:5-170；agent-session.d.ts:168-175 |
| 自定义消息和条目 | `pi.sendMessage` 发 `custom_message`，进上下文；`pi.appendEntry` 写 `custom` 条目，不进上下文；宿主用 `session.subscribe` 收 `entry_appended` | extensions.md:1627-1700；agent-session.d.ts:66-67 |
| 状态持久化 | 工具 `details` 随分支保存；`session_start`、`session_tree` 时从 `getBranch()` 重建 | extensions.md:2140-2178 |
| settings | `pi.getSettings()` 读合并设置；`registerFlag`；读项目配置前查 `ctx.isProjectTrusted()` | extensions.md:2134-2138, 1878-1895, 1179-1201 |
| 包安装和分层 | `pi install npm:/git:/路径`，`-l` 写项目层；同一包只加载一次；项目条目覆盖个人条目；对象写法按资源类型筛选 | packages.md:7-151；settings.md:152-167 |
| 权限和信任 | Pi 没有权限沙盒；信任只决定项目资源是否加载。权限闸门靠扩展在 `tool_call` 拦，MCP 工具同样经过 | security.md:27-82；extensions.md:429-444 |
| MCP | `mcp.json`（个人和项目）；`pi.registerMcpServer` 会话内注册。SDK 不自动加载，要加 `createMcpExtension`、`createToolSearchExtension`、`createCodemodeExtension` | mcp.md:30-274；sdk.md:116 |
| compaction | `session_before_compact` 取消或给自定义摘要；`ctx.compact()` 主动压缩 | extensions.md:534-600, 1288-1302 |
| 自定义 provider | `pi.registerProvider`；`ctx.modelRegistry.streamSimple/complete` 自己调模型 | extensions.md:1974-2117, 1216-1228 |
| 通信总线 | `pi.events`；SDK 宿主把自己的 `createEventBus()` 交给 `DefaultResourceLoader({eventBus})` | extensions.md:1965-1972；resource-loader.d.ts:76 |
| SDK 宿主装载控制 | `additionalExtensionPaths`、`additionalSkillPaths`、`extensionFactories`、`extensionsOverride`、`skillsOverride`、`customTools`、`noExtensions` | sdk.md:96-116；resource-loader.d.ts:75-131 |

最后一行只给宿主用，见第 3 节的限制。

## 2. 宿主保留清单

只有下面六类事留在宿主。新增宿主代码时，PR 里写明属于哪一类。

1. **富界面渲染。** 扩展只交数据；多题表单、卡片、面板、图片预览由宿主画（RPC 没有 `custom()`，rpc-extension-ui.md:16, 144）。
2. **跨会话的进程和界面。** 扩展跟一个会话 runtime 生灭（extensions.md:252-256）。多会话并行、开新标签、定时任务、后台计算作业的进程管理归宿主。bot 的定义、派发和交接本身是扩展包，宿主只负责显示。
3. **装载控制。** 包锁版、加载顺序、同名去重、override 由宿主传给 loader。
4. **项目信任弹窗。** 项目层扩展不参与 `project_trust`（extensions.md:431）；宿主经 `resourceLoader.reload({resolveProjectTrust})` 决定。
5. **系统级凭据保管。** `safeStorage` 和钥匙串只有宿主能用；以请求应答的方式供给扩展，密钥不进 `process.env`、不进日志。
6. **App 本身。** 界面语言、窗口、系统通知、自动更新、安装包锁版。

另一条硬约束：`pi.events` 不出 RPC 子进程，所以 Drone 保持 SDK 同进程运行。

## 3. 扩展和宿主之间的四条通道

只走这四条，不用闭包把宿主对象塞给扩展。

| 通道 | 扩展侧 | 宿主侧 |
|---|---|---|
| ① 工具结果 `details` | 普通对象，第一层带 `v` | 按工具名选渲染组件 |
| ② `pi.appendEntry` | 写 `custom` 条目，第一层带 `v` | 订阅 `entry_appended` |
| ③ `ctx.ui` | 调对话框和状态方法 | 实现 `ExtensionUIContext`，经 `bindExtensions({uiContext})` 渲染 |
| ④ `pi.events` 请求 | 发版本化请求，无人认领就降级 | 把自己的 `eventBus` 交给 `DefaultResourceLoader`，直接在总线上应答 |

禁止：

- 宿主新增 `customTools`。它会覆盖同名扩展工具。
- 新增靠闭包拿宿主对象（traces、存储、闸门）的内联扩展。
- 用内联扩展做事件转发。总线已经共享。

## 4. 包分层

| 层 | 包 | 放什么 | 仓 |
|---|---|---|---|
| 通用扩展 | `pi-core`、`pi-knowledge`、`pi-research`、`pi-inquiry`、`pi-discovery`、`pi-analysis`、`pi-evidence`、`pi-lab-tools`、`pi-studio` | 领域工具、通用提醒；`ask_user`、`set_status`、todo 提醒归 pi-core；`ssh`、`bio_*`、`webfetch`、`show_image` 等归 pi-lab-tools；能力发现与技能沉淀校验工具（`studio_*`）归 pi-studio | 扩展仓 |
| 科研 harness | `drone-harness`（`packages/harness`，按 Pi package 发布） | 能力路由（统一索引、能力目录 skill、`capability_load`、按轮 `drone-route-hint`、`/capability-reindex`）、资源简介、提示层、turn-context、守卫、交付检查、上下文蒸发、权限闸门和任务授权桥（含 16 个内置 skill 与 5 个内置 bot 定义） | 本仓 |
| bot | `pi-bots` | bot 定义用 Pi 惯例的 `agents/*.md`；派发（`subagent`）、交接（`contact_supervisor`、`handoff_*`）、bot 记忆和身份 | 扩展仓 |
| 宿主内联 | `drone-host`（不发布） | 桌面提示、回答语言、凭据应答、宿主事件、`compute_rerun`、`compute_sandbox_run` | 本仓 backend |

`drone-harness` 规则：

- 只依赖 Pi 公开接口和 `pi.events` 契约，不依赖 Electron、backend、desktop。
- 需要宿主的点一律「发请求，无人认领就降级」。在终端 Pi 里装上就能用：权限闸门走终端对话框，交付不做签名复核。

- 能力路由（T770）：宿主不再选工具或 skill。按轮 hint 和点名展开归 harness；工具可见性靠 Pi 的 `deferred` 和 `tool_search`。宿主只做三件事：在会话自己的总线上应答 `drone:harness/model-settings/v1`（决策模型配置，支持 `hosted-jev` 与本地 ONNX 引擎 `laya-local`，密钥只在内存）；保留用户按会话关掉的 skill；路由卡读 `drone-route-hint` 的 `details`。
- 其他已登记的 `pi.events` 版本化通道（无人认领均安全降级）：
  - `pi-research:render-pdf-pages`（v1）：宿主 `pdf-render-bridge.ts` 用隔离隐藏窗口把 PDF 指定页渲染为 PNG 供 `@gyoungwe/pi-research` 视觉读取；终端/无宿主时回退文本提取。
  - `drone:harness/decision-corpus/v1` 与 `drone:harness/recall-outcome/v1` 记录决策语料和结果。
  - `drone:harness/vault-candidates/v1` 仅接收知识库候选。会话历史由 harness 就地召回。

**记忆**由 pi-core 整块注入许可范围内的项目和全局正文。完整入口通过 `pi.appendEntry` 记录工具观测、摘要提案和处理结果。终端配置 `pi-core.summaryModel` 为 `provider/model` 后，用 `/memory-review` 审阅并选层。宿主读取活动分支条目，NSH 和记忆页共用 `PiCoreLibraryLoader`，写入回执取自工具结果。

**迁入旧观测**前退出旧版，先核实目标项目可信。用 `node scripts/import-memory-observations.mjs <旧库路径> <映射.json> <新版pi-core/dist/lib.mjs>`。映射键为库内原 project_id，值为目标项目绝对目录，全局记录用 `"@global": true`。指定目标 `PI_CODING_AGENT_DIR`。未映射即中止，旧库只读保留。核对 exported 与 verified 相等，重复运行 inserted 为 0。离线回归用 `node scripts/test-import-memory-observations.mjs <新版pi-core/dist/lib.mjs>`。

加载：随 App 内置并锁版本，按 Pi package 语义加载。开发态取工作区里的 `packages/harness`，打包态拷到 `resources/harness-package`。用户层同名副本，以及 settings 顶层 `extensions` 里指向宿主包副本的路径，都会被跳过。用户可选在原生 Pi 里启用同一锁定版本。

## 5. 共用 `~/.pi/agent` 的规则（不隔离）

1. **私有文件收进 `~/.pi/agent/drone/`。** 审计、项目花名册、计算、频道等都放这里。Pi 原生文件（settings、auth、models、mcp、trust、sessions）和扩展自己的目录原地不动。迁移由宿主首启做一次，写后回读。
2. **共享文件只经 Pi 的 manager 写，写前重读。** 用 SettingsManager、AuthStorage 等。`settings.json` 不写 Drone 私有键。
3. **包身份。** 同名就是同一个包，随 App 的版本胜出，只跳过用户层同名副本。第三方包、`~/.pi/agent/extensions/*.ts` 照常加载。要裁剪就在 `pi config` 里关，两边同时生效。
4. **Drone 专属提示和事件只出现在 `drone-host`。** 共享包里不写「你运行在 Drone」。
5. **宿主 `uiContext` 降级。** `setWidget` 显示为会话小部件，`setTitle`、`setWorking*` 为 no-op，`custom` 返回 undefined。和 RPC 模式一致，不抛错。
6. **会话共用 `sessions/`。** 原生 `pi /resume` 能接着跑 Drone 的会话。Drone 的侧车文件（轨迹、intents）不放进去，改成会话内 custom 条目或放 `drone/traces/`。
7. **开发版用 `~/.pi/agent-dev`。** 它是开发沙盒，不是产品隔离。安装版和原生 Pi 共用 `~/.pi/agent`。
