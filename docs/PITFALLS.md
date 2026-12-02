# Drone 踩坑记录（来之不易，勿重踩）

> **遇到怪问题先来这里查**：疑难 bug、构建/打包异常、SDK 行为反直觉——先按下方「症状快速索引」找条目，再决定要不要自己踩一遍。
> 配套阅读：`docs/INDEX.md`（项目索引，「想改 X 改哪里」）；AGENTS.md「UI 截图调试」「常用命令·本地内测打包」两节还有各自的实操坑。
> 新踩的坑记到这边（注明日期与修复点），别只在会话里说。

## 症状快速索引

| 症状 / 场景 | 条目（章节） |
|---|---|
| 全 app 卡死、日志/磁盘分钟级 GB 暴涨、renderer unresponsive | 一 · 0.4.6 冻结事故 |
| 流式期间白屏、`error #185`、无限重渲染整树卸载 | 一 · 0.5.0 白屏事故；四 · Zustand selector（#185 另一成因） |
| 扩展注册的工具模型用不了、模型说「工具列表为 none」 | 二 · createAgentSession tools 白名单 |
| A managed tool keeps executing an old in-process implementation | 2026-11-12 · First tool registration wins |
| Desktop `deep_research` stops before summary review | 2026-11-27 · Desktop `deep_research` token budget |
| 设置页永久 Loading、模型列表为空 | 二 · runtime.refresh 网络挂起 / getAvailable 返回空 |
| 权限 confirm 弹窗不生效 | 二 · bindExtensions 注入点 |
| preload 加载失败（sandbox 下 require is not defined） | 三 · preload 必须 CJS |
| main 进程 import workspace 包行为异常（外部化/旧产物） | 三 · externalizeDepsPlugin |
| 打包产物缺 pi SDK、Electron 版本漂移 | 三 · 打包两个坑 |
| Electron 二进制下载不动、npm 拦 postinstall | 三 · Node/npm 环境 |
| 新增 UI 文案只显示一种语言 | 四 · i18n 双字典 |
| 检查脚本没有任何输出就退出 0 | 检查脚本经符号链接运行时静默通过 |
| 想给受管插件开 worker 线程 | `--allow-worker` 会让插件脱离 `--permission` |
| 凭证泄漏风险、密钥误提交 | 五 · 绝不打印/提交 API key |
| LAN 页连接僵死不重连、状态「重连中/已连接」反复跳 | 二 · SSE 心跳必须是命名事件帧 |
| LAN 对话页正文重复出现在末尾、run 结束又恢复正常 | 二 · 流式增量帧不可重放（healing 兜底差量） |
| 流式输出时整个 Markdown 区域随 token 节奏闪烁、尾部文字半透明往上爬 | 四 · markstream fade 的临时合成层（已修：组件 API 关闭 fade） |
| 代码块顶部两行无法拖选、标点偶发橙色框 | 四 · 悬浮 header 命中层 + Monaco Unicode 高亮（Monaco 已于 2026-11 下线，橙框成因随之消失） |
| 测试里分析 / 审核 bot 不在列表、派活报 `bot-keychain-unavailable`、分析结果交付报「no usable system keychain」 | 2026-11-30 · 交接签名要注入钥匙串 |
| 晨间简报标了「我已处理」，任务书卡上还算等你定（或反过来）；重置签名密钥后记录全部「无法核对」 | 2026-11-30 · 「已处理」只有一个标记；重置签名密钥（T671） |
| 产物里莫名出现几十 MB 的编辑器资源 / 删了代码包体却不降 | 三 · optional peer 只约束运行期，不约束构建期（vite 会把 optional peer 的整棵依赖树打进产物） |
| 流式代码块期间 renderer 内存冲到几百 MB，settle 后回落 | 四 · 流式代码块每次追加都整段重高亮 = O(n²)（用 `node.loading` 的未闭合标记去抖） |
| 门禁显示 `same as last run` 的 exit 0，其实早就挂了 | 三 · 门禁输出阶梯会缓存（「same as last run」不是重跑） |
| onDragStart 里拿不到拖拽尺寸（`active.rect.current.initial` 恒 null） | 四 · dnd-kit rect ref 填充晚于 onDragStart |
| 报错文案悬在空态页不消失、切新会话还在 | 四 · store 级 error 字段永不清理（已修：改 toast + 乐观回滚） |
| Google Vertex 填了 key 仍 401「API keys are not supported by this API」 | 二 · Vertex 只支持 ADC/服务账号（api_key 路径必败，桥接层已剔除 api-key 选项） |
| 随便说「你好」就弹出「知识库检查未通过（interrupted）」 | 二 · 知识发布门禁把 LLM 失败误报成知识检查失败 |
| `/obsidian-setup` 等斜杠技能填完路径后输入框像卡死 | 二 · 扩展命令里嵌套 await sendUserMessage 会占住 sending |
| B3 RNA-seq 在本机无法直接验证 Nextflow/Slurm | 六 · Compute B3 只走 fake runner；真实集群条件单独确认 |
| 设置页提示「已保存」但实际没保存（参数超出 schema 限制） | 四 · 宿主契约参数校验失败曾是 resolve 错误信封（已在 preload 统一转 reject） |
| Google Antigravity 登录后返回 400 `INVALID_ARGUMENT` 或 403 `UNSUPPORTED_CLIENT` | 二 · Cloud Code Assist ClientMetadata 枚举 |
| 生信任务 trace 显示 `skills: []`，模型退回临时脚本 | 二 · 研究 skill 路由与开发态资源同步 |
| 未选项目时知识 PDF 预览报 `Invalid arguments for host method file:preview` | 2026-10-26 · 可选 IPC 参数与显式 undefined |
| 读取型 native 工具注册即报 Unsupported native Pi API: events | 2026-10-28 · 原生适配器提前读取未支持 API |
| 摘要写过但缺 reviewed receipt、specialist 不继续 | 2026-10-28 · 研究摘要必须消费真实 delivery handle |
| 不装知识插件后扩展通知丢失、旧 context 继续通知 | 2026-10-28 · SDK 退订与通用通知 |
| 受管任务一轮对话后即 `Task storage failed … requires an idle session` / `caller completed` | 受管插件的状态卡要等运行结束、在调用内等待 |
| Ordinary native delivery exposes unchecked knowledge drafts or provider protocol | 2026-11-12 · Ordinary native delivery bypassed the legacy publication owner |
| Research host smoke reports `2 !== 1` for `receipt_journal.buffered` | 2026-11-27 · The research receipt journal counts the run-opening call |
| Packed SDK fixtures fail with `sessions.getTaskGrants is not a function` | 2026-11-27 · Packed session substitutes drift from SessionServicePort |
| 安装包里 `ELECTRON_RUN_AS_NODE`、`NODE_OPTIONS`、`--inspect` 不起作用，或 `SIGUSR1` 让应用直接退出 | 2026-11-30 · 安装包开了 Electron fuses |

## 2026-11-30 · 安装包开了 Electron fuses

`electron-builder.yml` 的 `electronFuses` 关了 `runAsNode`、`enableNodeOptionsEnvironmentVariable` 和 `enableNodeCliInspectArguments`，开了 asar 完整性校验和 `onlyLoadAppFromAsar`（T668）。打包后的 Drone 因此有以下表现：

- 不能把 Drone 本体当 Node 用：`ELECTRON_RUN_AS_NODE=1 Drone -e …` 会启动一个普通窗口。宿主的子进程必须用 `pluginRuntimeExecutable(runtimeDirectory)` 返回的 `Resources/plugin-runtime/node`，不能用 `process.execPath`，否则只在开发态能跑。
- 忽略 `NODE_OPTIONS` 和 `NODE_EXTRA_CA_CERTS`，启动时还会把这两个变量从自身环境里删掉，所以它起的子进程（agent 的 bash、npm、MCP 服务）也拿不到。要给打包态加代理 CA，用 `DRONE_EXTRA_CA_CERTS` 代替（指向 PEM 文件的绝对路径）：宿主启动时把证书并入默认信任，再把 `NODE_EXTRA_CA_CERTS` 设回同一路径给子进程（T683）；P7 验收的 `P7_PROXY_CA` 也改由它传。
- 不开 Node 调试器：`--inspect` 不生效，`SIGUSR1` 按默认动作直接结束进程。Chromium 的 `--remote-debugging-port` 不受 fuse 管，打包验收仍然可以用它。
- 改动 `app.asar` 的任何一个字节，启动时会报 `ASAR Integrity Violation` 并退出；asar 外的文件不在校验范围内。

`afterAllArtifactBuild` 钩子 `scripts/verify-desktop-fuses.cjs` 会读回 fuse，与配置不符时让打包失败。在工作区打包前，要把软链到主检出的 `node_modules` 换成复制品（见下文「软链 node_modules」一节），否则 electron-builder 找不到传递依赖，asar 会缺包，应用启动时停在主进程报错的弹框上。还要设 `CSC_IDENTITY_AUTO_DISCOVERY=false`，否则它会自动选中本机钥匙串里的开发者证书去签名。

## 2026-11-27: Packed session substitutes drift from SessionServicePort

The packed Inquiry managed UI and Discovery → Inquiry SDK fixtures kept hand-written session substitutes after `createDesktopRuntime` began requiring `getTaskGrants()` and source/workspace capabilities. Without explicit candidate tarball environment variables these suites skip by design, so ordinary CI cannot detect that drift. Reuse the real `SessionService`, check it against `SessionServicePort`, isolate its state, and run the opt-in installed-package cases before claiming acceptance. Keep the fixture's agent and Desktop profile directories aligned with the P5 storage registrations. Passing setup alone does not prove revocation, recovery, or cleanup; retain those assertions and report later runtime failures separately.

## 2026-11-27: The research receipt journal counts the run-opening call

In `pi-research@0.4.1`, `research_loop(action="start")` is an admitted tool execution that opens the run and counts toward its step budget, even though no run was active at admission. The SDK `read` is a separate in-run step. `research_loop(action="status")` only inspects the journal; it does not add a receipt. Keep the exact expectation of two buffered receipts for the `start → read → status` sequence in `scripts/check-research-host-session.mjs`.

## 2026-11-12: Ordinary native delivery bypassed the legacy publication owner

Desktop creates a native delivery bootstrap even when no selected package requires managed publication.
Treating the bootstrap's presence as exclusive publication ownership bypassed the registered API 1.x /
pi-knowledge 0.2.1 projector: raw stream events and unsealed polling drafts could reach consumers.
Use `NativeSessionDelivery.isOrdinary()` with the same current-run policy as event projection. An absent or
ordinary delivery uses the explicitly registered legacy projector; required and closed delivery keep their
managed boundary, without applying both owners. SDK exports read persisted entries, so event projection
also protects their content. Keep the publication suite's built-in-core bootstrap and its assertions intact.

## 2026-11-12: First tool registration wins

Pi keeps the first registration of a tool name. Drone loads bundled extension paths before built-in package entries, so an old bundled registration shadows the managed implementation even when the managed runtime loads successfully. During a cutover, remove the old `registerTool` block and its unused helpers, rebuild the bundle, and verify the selected tool's metadata and actual SDK receipt. For Zotero, `research_zotero_status/save/update` belong only to the built-in pi-research managed runtime; its status tool supplies the `research-zotero` family and its write results supply `details.cards`. Keep setup and the legacy acceptance verifier until P3.

## 2026-10-28：原生适配器提前读取未支持 API

managed Pi proxy 的属性读取本身会明确拒绝未支持 API。`createKnowledgeNativeAdapter` 曾在注册前读取 `pi.events`，让只用 registerTool/on 的两个读取工具也加载失败。按扩展实际请求再读取，保留真正请求时的拒绝；不要用 optional chaining 探测会抛错的 API，也不要静默伪造 event bus。真实 tarball→权限受限进程→SDK 回归需启用，默认跳过的 fixture 不能证明包可加载。

## 2026-10-28：研究摘要必须消费真实 delivery handle

只注册工具却丢弃 `registerResearchExtension` 返回值，会让旧 writer 只写 summary 而缺少 reviewed receipt；手写 answerable metadata 的成功测试因此是假前提。生产链必须经过当前 read ledger/revision、真实模型隔离审阅和写后回读。首次写入前逐一检查 summary/history/Vault 的真实路径，run_dir 校验不能保护其兄弟 symlink 目录；临时文件完成后再检查 preimage，失败清理本次临时文件。这里是乐观路径 CAS，不宣称跨进程原子 compare-and-replace；回滚遇到人工更改须保留并报告 partial。

## 2026-10-28：SDK 退订与通用通知

官方 `events.on()` 返回退订函数，测试替身应使用 `createEventBus`。Pi 1.1.0 的 session.dispose 不会移除 extension onError 监听，`session/extension-errors.ts` 用同 callback 的公共 runner.onError 退订，并覆盖 reload；2026-12-02 按 Pi 1.7.0 复核：`dispose()` 只 `invalidate` runner，`errorListeners` 仍不清空，退订保留；再升级 SDK 后需重新验证删除条件。notify 沿通用 SessionEvent 发送到 toast，主/子会话结束后旧 context 不能继续发，消息不落 trace，不能依赖知识插件。生成 `.pi` 后对 manifest 运行 Biome formatter，并验证 source/output 哈希；不手工修改 bundle。

## 2026-10-26：可选 IPC 参数与显式 undefined

`previewFile(target, cwd?)` 的调用方会将不存在的 cwd 显式传为 undefined，Electron 保留这个参数位置。若 schema 只有 `[string]` 和 `[string, string]` 两个元组，`[target, undefined]` 会在读取文件之前被拒绝。按公开 PiApi 的可选签名修正 filePreview/resourceOpenExternal 的对应 schema；不要要求用户先选项目，也不要全局删除 undefined（其他接口可能需要保留其参数位置）。`preload/file-preview-contract.test.ts` 穿过真实合同绑定与文件读取，覆盖空项目绝对路径和 confinement 边界；打包后还须用没有选过项目的 profile 点击 PDF 引用。

## 2026-10-25：npm 缓存可能掩盖本地候选包锁完整性错误

相同版本的候选 tarball 重建后，`package-lock.json` 的 integrity 可能仍指向旧字节。已有 npm 缓存时 `npm ci` 曾通过，但空缓存直接报 `EINTEGRITY`；不能据此删除校验或更换已验收包。先核对受版本控制的 tarball 与证据 SHA-256，再将锁文件 integrity 与该文件的 SHA-512 对齐，使用隔离 HOME/npm 缓存重新安装并跑完整门禁。知识整页合并时仅修正插件仓库 API 1.2.0 锁校验值，候选包字节未变；此前缓存安装结论由本次空缓存检查替代。

## 2026-10-25：npm 发布成功退出仍可能尚未公开

`npm publish` 返回 0 不等于公共版本可安装。本轮 research 发布后 `npm view` / 官方 tarball 均返回 404，随后上传报 `E409 Cannot publish over previously staged version`；因此不能仅凭 404 判断“没有写入 registry”，也不要通过升级版本号绕过。先确认公共元数据、tarball 和 `npm stage list`；本轮也观察到被拒绝重复上传的研究版本未出现在可批准列表，不能把空列表作为重传依据。该研究版本随后出现在公开 registry，最终下载哈希与原候选一致。

明确使用 staged publishing 时，`npm stage publish <tarball>` 返回 stage ID；`validating` 是 npm 正在处理，必须等到可批准状态，再核对阶段包哈希并完成 `npm stage approve <stage-id>` 的 2FA。公开下载、完整性、干净安装和宿主验收完成后才能关闭发布项。该命令需要 npm CLI 11.15.0+ / Node 22.14.0+；本轮使用隔离安装的 npm 12.2.1，没有修改全局 npm。认证回调链接、token 和 OTP 不得进入日志或证据。见 [npm 官方 staged publishing 文档](https://docs.npmjs.com/staged-publishing/)。

## 2026-10-24：任务门禁必须使用所属会话的工具清单

正式包中 `research_prepare_knowledge` 的 `drone.readOnly` 已进入宿主 runtime，但 SDK 的 `tool_call` 钩子在注册作用域外运行。任务门禁读取了默认 runtime，首轮把只读调用记为副作用，下一轮同参数调用被 `idempotency-check` 拒绝。不要通过清空账本、硬编码工具名或进程级清单来绕过。

The historical native guard used `withHostRuntime(pi, ...)` to query the declaration in the current binding, including when the host announced its runtime after extension registration. `task-manifest-session.test.mjs` now isolates the host contract: the real independently bundled knowledge extension declares its tool read-only in its own standalone runtime, while another runtime has no such declaration. Managed pi-core guards consume SDK `annotations.readOnlyHint` through `session.tools`; a legacy `drone.readOnly` declaration alone does not establish managed guard coverage. Repeated-call behavior needs separate guard evidence, and source tests do not replace packaged GUI acceptance.

同轮正式包重验还发现：`build:extensions` 默认保留现有输出，但曾把传递依赖的新摘要写进旧输出的 manifest，`check:extensions` 因而误判通过。生成器现在拒绝这种依赖漂移且不更新 manifest；必须 `npm run build:extensions -- --force` 重建。回归在 `scripts/check-build-inputs.test.mjs`，第二个含旧 bundle 的中间 DMG 已废弃，不能计入最终 PASS。

知识阅读器还必须在 backend 自己的 `pi-knowledge` 模块实例安装 `loadWorkspaceConfig` 端口；只在动态扩展的 bundle 中配置不会影响 backend。带 `project` 的真实方法笔记曾在点击引用时触发 `Workspace config host is not configured`。`knowledge-host-ui-reading.test.mjs` 独立打包扩展、从宿主 UI 端读取实际笔记，避免源码测试共享模块后掩盖此问题。

## 2026-10-24：正式包沙箱的运行时与打包边界

- Electron 43 的 Node 24 无网络权限控制。禁止把 bad-port fetch 错误当禁网成功；必须用父进程可达的 HTTP 端点检查 `ERR_ACCESS_DENIED` 和服务端零请求。正式包现使用独立、摘要校验的 Node 26.12.1。
- Pi 1.1.0 的 `extensionsOverride` 发生在源码执行之后，不能用于沙箱拦截。补丁必须在两个 trust pass 的 import 前运行，错误返回诊断，不得回退宿主执行。
- esbuild 会启动本地二进制；从 `app.asar` 加载会出现 `ENOTDIR`。通过物理 `app.asar.unpacked` 解析 esbuild，第三方依赖保留安装位置以支持 jsdom 的资源读取。临时目录用 realpath，避免 macOS `/var` 与 `/private/var` 权限路径不一致。
- 打包前必须固定输入。不要把会触发 `fetch:plugins` 的 typecheck/test prehook 与 electron-builder 并行；本轮中间产物曾出现 ASAR 内文件内容错位，已废弃。依次完成资源准备、检查、构建、打包，再从最终 DMG 安装复验。
- 市场首次挂载若先切换 catalog type 就 return，会跳过 installed packages 刷新；首次进入的已安装列表必须独立刷新，已有回归测试。

## 一、事故复盘（含可复用诊断手法）

## 六、Compute B3：本地 seam 不等于真实集群

`@drone/compute` 的 WorkflowSpec 编译、Nextflow `-preview` argv、direct/Slurm
executor 选择、固定 runner 协议、MultiQC 阈值和远程 provenance 都可以在本地
用 fake runner 验证。它们不会证明目标主机已经安装 Nextflow、容器镜像已经缓存、
Slurm 命令可用，或样本结果具有科学有效性。内置 nf-core/rnaseq test-profile
使用的是 preview fixture；其 `test-profile-pinned` revision 和 unresolved
container digest 会被 B3 authorization/scheduler gate 拒绝，不能作为真实提交。
真实 smoke 必须在一次授权合同内由宿主 transport 执行，并保留流程 revision、容器 digest、scheduler job id
和回收产物校验；MultiQC 通过也仍保持 `reviewed=false` 与
`scientificallyVerified=false`。

### 0.4.6 全 app 冻结事故（2026-08-23）

glm-5.3 流式输出病态空白 thinking（纯 `\n    ` 洪流永不终止），pi SDK 每条 `message_update` delta 都携带全量累积快照（`partial`+`message` 两份）→ trace 落盘平方放大，**3 分钟写 12.7GB**；巨型事件再经 IPC 无上限转发 renderer → 堆爆 unresponsive。

修复三层全在 `session-service.ts`（`services/session-events.ts`，原 `pi-backend.ts`）的 `emitEvent` 单点：

1. `session/event-slim.ts` 剥快照（下游只吃 delta 白名单，终态靠 `message_start/end` 全量）
2. `session/stream-guard.ts` 熔断（连续空白 >8KB / 单消息 >2MB → abort+丢弃后续）
3. `session/trace.ts` 加固（巨事件截断标记、join 失败丢批不重试、flush 后按字节轮转、缓冲兑底）

**教训**：任何转发模型流式事件的中间层，都必须先瘦身再分发。诊断现场在正式版 `~/Library/Application Support/@drone/desktop/logs/` + `~/.pi/agent/sessions/*/traces/`。

### 0.5.0 流式期间反复白屏（2026-08-24，React #185）

`StreamingMarquee.tsx` 的无依赖 `useLayoutEffect(() => measure())` + ResizeObserver 双测量通道自成反馈环（measure→setMetrics→重渲染→再 measure，仅靠测量值相等守卫刹车），文本增长跨过溢出 class 翻转边界时 RO 回调与 effect 交错 → 守卫失效 → 无限更新 #185 → 整树卸载白屏。概率性触发，0.4.6 引入、当天 4 次。

修复：effect 加 `[text]` 依赖；防御：`AppErrorBoundary` 接线进 `main.tsx`（渲染期异常落到可恢复错误页而非白屏）。

**注意 #185 有两个不同成因**：本条是 effect 自激，zustand selector 不稳定是另一条（见下）。

**诊断手法可复用**：正式版症状在 `logs/main-*.log` 搜 `error #185`；dev 复现 = 把 trace 事件序列直接注入 renderer（`useTranscriptStore.getState().applyEvent`，详见 `scripts/repro-full.mjs` + `docs/INDEX.md`），比猜快得多。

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

## 三、构建 · 打包 · 环境

### 门禁输出阶梯会缓存：「same as last run」不是重跑（2026-11-26）

Jev 的输出阶梯会缓存检查命令的结果。`npm run lint` 连续多次输出
`✓ exit 0 · 274 lines · chunk 3b5356d9 · **same as last run**` 时，那**不是**真实重跑——是缓存命中。真实情况可能是 lint 早已失败（formatter error、函数超长），而缓存让每次都显示 exit 0。

**判据**：看到 `same as last run` 就不要采信它的 exit code。用 `JEV_RAW=1 <命令>` 取原始输出与真实退出码，或直接调底层命令（如 `npx biome check .`）确认。

配套的第二条：**biome 的 lint 诊断默认是 info / warning 级，exit code 由 error 级决定**。排查时先看 severity 分布（`--reporter=json`），别把满屏的 info/warning 当成失败原因——那些在 base 上同样存在、同样不是失败。

（实例：T526 里 `npm run lint` 长期显示 exit 0，实际是 `ChatCodeBlock.tsx` 的 formatter error + `complexity/noExcessiveLinesPerFunction` 超 60 行，被 `scripts/check-lint-baseline.mjs` 拦下。）

### preload 必须是 CJS

sandbox 下渲染进程不加载 electron-vite 默认的 ESM 产物。config 强制 `format: "cjs", entryFileNames: "index.cjs"`；`main/window.ts` 加载 `../preload/index.cjs`。

### `externalizeDepsPlugin` 会把 workspace 依赖也外部化

main config 用 `exclude: ["@drone/backend", "@drone/shared"]` 并 alias 到源码；pi SDK 保持 external。

### Node >= 22.19。npm 11 默认阻止 Electron postinstall（需 `npm approve-scripts electron`）

二进制下载走 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`。

### 打包两个坑

pi SDK 必须声明进 `packages/desktop/package.json` dependencies（electron-builder 只从 desktop 依赖树收集）；electron 必须钉精确版本。发版/CI 细节全在 `.local/docs/release.md`（本地文档，不入库）。

### optional peer 只约束运行期，不约束构建期（2026-11-26）

`markstream-react@0.0.55` 把 `stream-monaco` 声明为 **optional peer**，并对它做**动态 `import()`**（运行期失败就回退 null）。但 vite/rollup 打包时只看「`node_modules` 里存在这个包吗」——存在就把整棵依赖树拉进产物：`stream-monaco` 的 chunk **静态** import `monaco-editor/esm/vs/editor/editor.api`，于是 monaco-editor 的 ~19.7 MB worker + 编辑器内核全部进了 `out/renderer/assets`，哪怕运行期永远走不到那条路径。

判定一个包是否真进了产物，不能看 `package.json`，要看产物目录的大文件清单：

```
find out/renderer/assets -type f -exec stat -f %z {} + | sort -rn | head -20
```

对策是**构建期替身**：`electron.vite.config.ts` 的 renderer `resolve.alias` 把 `stream-monaco` 指向 `src/renderer/src/vendor/stream-monaco-stub.ts`（只导出空 `preloadMonacoWorkers`）。语义上等价于「该可选依赖缺失」——正是 markstream 自己 `try/catch` 已处理的状态。实测 renderer 产物 59,895,776 → 24,498,752 字节（-59.1%），产物内 monaco 资产清零。

## 四、Renderer / React

### Zustand selector 必须返回稳定引用（模块级 `EMPTY_ENTRY`）

内联 `?? []` 新数组会触发 React error #185 无限渲染（与 0.5.0 事故的 effect 自激是两个不同成因，症状相同）。

### CDP 冒烟往 store 注入状态必须用完整对象形状（2026-08-29）

`cdp-eval` 里 `useSessionsStore.setState({ sessions: [ { sessionId: 'x' } ] })` 这类缺字段注入会炸渲染组件（如 `TabPill` 读 `session.name.split` → TypeError，错误边界兜住但 UI 白屏重挂）。安全手法：**不碰 sessions 列表**，只对 transcript `bySession` 做函数式合并注入完整 SessionEntry 形状（各字段齐备），测完删 key；或先存原 entry 引用、最后还原。同理不要整体覆盖 `bySession`（会抹掉真实会话，App 重载时连锁出错）。

### CDP 小区域 clip 截图偶发连续 blank，全窗截图正常（2026-09-06，permission-mode 手测）

症状：`Page.captureScreenshot` 带 `clip`（如 composer 底栏 560×95 的小区域）时偶发 4 次重试全 blank；同帧全窗无 clip 截图正常。与 AGENTS.md 已记的「偶发整帧空白」同类合成器瞬时状态，但**小 clip 更易触发且重试也救不回**。对策：能用全窗截图就全窗（事后裁）；必须要小区域时改用 DOM 计算样式断言（`getComputedStyle` 颜色/位置）代替像素级验证，别在重试上耗时。

### markstream fade 的临时合成层 = 整个 Markdown 区域随流闪烁（2026-09-05 初修，2026-09-08 根治）

症状：流式输出时正文随 token/commit 节奏整块闪一下；慢模型频率低，快模型频率高。库机制：`fade=true` 时每次可见文本 commit 都把新增量包进 `span.text-node-stream-delta`，跑 `opacity:0→1` 动画并带 `will-change:opacity`；动画结束后再沉淀进普通文本。除了尾部直接变淡，高频创建/销毁临时合成层还会让同一文本排版区域的合成/抗锯齿观感一起跳，看起来像整个 Markdown 被重绘。

2026-09-05 初修把 `--stream-update-fade-duration` 压到 8ms，只缩短了动画，没有消除临时 span 与合成层切换，仍会按模型输出频率闪。2026-09-08 根治：桌面和 LAN 的 `Markdown` 都从组件 API 传 `fade={false}`，保留 `smoothStreaming` 的 pacing。注意这与 CSS `animation:none` 不同：`fade=false` 会让库直接走稳定文本 span 分支，不创建 fading span，也不依赖 `animationend` 沉淀。

已排除的候选（实证手法可复用）：组件 remount / 整树重渲 / 块级 fade-node 重播 / controller.reset 重播（reset 是即时全亮）。给 store 注入合成 `text_delta`，页面侧用 MutationObserver + 节点身份采样 + `animationstart` 监听验证：`.markdown-body` / `.markstream-react` 身份不变，而开启 fade 时每个 smooth commit 都启动 `markstream-react-text-node-stream-update-fade-*`。次级因素：代码块 fence 打开后先渲纯文本 fallback 再换 Monaco（空闲时约 32ms，主线程忙时更长）。

### 代码块顶部不可选 + 标点橙框（2026-09-08）

两个独立原因。顶部不可选：为保留复制按钮而把 `.code-block-header` 绝对定位到代码块顶部，header 实际高 38px，恰好覆盖 18px 行高的前两行；`:hover/:focus-within` 曾把整条 header 设为 `pointer-events:auto`，透明区域也会截获拖选。修复为 header 始终 `pointer-events:none`，仅 `.code-action-btn` 恢复 `pointer-events:auto`。

标点橙框：Monaco 默认 `unicodeHighlight` 会给全角标点、不可见字符和易混淆字符生成 `.unicode-highlight` 描边，模型输出中混入这类字符时看起来像随机残留框选。只读展示没有可执行的修复动作，桌面与 LAN 的 `Markdown.tsx` 都通过 `monacoOptions` 关闭三类 Unicode 高亮，并一并关闭同词、符号 occurrence 和括号匹配 decoration；真实拖选高亮保留。诊断时用 `elementFromPoint` 检查顶部文本命中、`.view-overlays .selected-text` 检查 Monaco 内部选区；不要用 `window.getSelection()` 判断，Monaco 选区不走浏览器 Selection API。

> 2026-11-26 更新：Monaco 已整体下线（见「optional peer 只约束运行期，不约束构建期」）。标点橙框的成因随 Monaco 一并消失，不再需要 `monacoOptions`；`.code-block-header` 仍保留 `pointer-events:none` + 仅 `.code-action-btn` 恢复 `pointer-events:auto` 的规则（复制按钮改由 `chat/ChatCodeBlock.tsx` 渲染，是 header 的**直接 button 子元素**——再包一层 `div` 就会被「藏掉库的语言胶囊」那条 `> div:first-child{display:none}` 规则一起藏掉）。

### 流式代码块每次追加都整段重高亮 = O(n²)（2026-11-26）

症状：Shiki 版本的聊天代码块在流式期间 renderer 私有内存冲到 ~194 MB（settle 后回落，看起来像泄漏，实为 GC 延迟的垃圾）。

原因：未闭合的围栏每来一个 token，代码段就整体变长一次；若每次变化都重新分词，n 次追加 × O(n) 分词成本 = **O(n²)** 次 token 分配。250 行的块流式期间能堆出几百 MB 临时垃圾。

修复：利用解析器的**未闭合标记**——`stream-markdown-parser@1.1.4` 给未闭合围栏的 `code_block` 节点打 `loading: true`。`chat/ChatCodeBlock.tsx` 据此判断「还在流式」：流式期间先渲染等宽纯文本，内容稳定 200 ms 后只高亮一次；围栏闭合（`loading` 变 false）时立即高亮。

要点：**首帧必须立即出内容**（历史消息不能白闪），只有「后续变化」才去抖。回归测试断言：未闭合围栏连续追加 5 次期间 `highlightCode` 一次都不被调用，内容稳定后恰好被调用 1 次。

（`stream-markdown@0.0.16` 有官方的 `createShikiStreamCachedRenderer` 能复用增量语法状态，但把它加进 `package.json` 就是新增直接依赖，违反「零新依赖」红线，故自行实现去抖。）

### dnd-kit：`onDragStart` 里 `active.rect.current.initial` 恒为 null（2026-09-05）

`activeRects` 是个 ref，初始 `{initial:null, translated:null}`，**在 onDragStart 分发之后的 effect 里才填充**——事件回调里读到的永远是 null。要拖拽起始尺寸：给可拖节点加 `data-tab-id` 之类的锚点，回调里 `querySelector` 实测（SessionTabBar ghost 宽度就是这么做的）。

### UI 文案走 `useT()` + `zh`/`en` 字典（`renderer/src/i18n/`）

新增字符串两个都要加。

### store 级 `error` 字段永不清理 + 裸字符串渲染 = 报错跨会话残留（2026-09-12 修复）

症状：新会话空态页 Logo 下方永远悬着一条红色报错（如 `Error invoking remote method 'session:setModel': ...`），切会话/新建会话都不消失。根因：`useSessionsStore` 曾有全局 `error` 字段，7 处 catch 写入却无处重置，唯一渲染点是 EmptyState 里一段裸 `<p>`（统一报错系统建立前的遗留）。教训：**会话动作类失败（建/开/分叉/撤回/切模型）是 UI 动作反馈，走 toast（非阻塞自动消失），不进 store 长期态**；乐观更新失败按 `setSessionPermissionMode` 范式回滚。已删字段改 `pushToast` + 乐观回滚；`errText` 顺带剥 Electron IPC 包装前缀（`Error invoking remote method 'x': Error: `）保证 toast detail 可读。后续任何新 catch 不要再往 store 塞裸错误字符串。

### 宿主契约参数校验失败是 resolve 错误信封，不是 reject（2026-10-06）

症状：设置 › Zotero › 网页 API 填 21 位群组 ID（schema `maxLength: 20`）点保存，界面显示「已保存」，上方仍是「未配置」。根因：`main/ipc/bind-contract.ts` 在 `Check(method.args, args)` 失败时**返回** `{ code: "invalid_arguments", titleKey, detail, ... }`，preload `exposeContract` 原样透传，`await window.pi.x()` 不会进 catch；调用方把任何返回值当成功。修复点：先在 `ZoteroWebApiSection` 用 `isZoteroWebApiStatus` 校验返回形状；随后统一在 preload `exposeContract` 里把 `invalid_arguments` / `invalid_result` 信封转成 reject（`HostApiValidationFailure`，消息为信封 detail），所有经契约的 `window.pi.*` 调用失败都会进 catch。教训：IPC 层的「失败」必须是 reject，不能是 resolve 一个看起来像结果的对象。

### Pi 的 mcp.json 认 `enabled: false`，不认 `disabled`；ZOTERO_LIBRARY_TYPE 要单数（2026-10-08）

症状一：MCP 面板里关掉的服务器（以及 `/zotero-setup` 注册的「默认关闭」zotero）照样被 pi-mcp-adapter 启动。根因：`~/.pi/agent/mcp.json` 和项目 `.pi/mcp.json` 是 Pi 自己的格式，adapter 5.x 用 `translatePiMcpServer` 翻译，只把 `enabled: false` 变成禁用，`disabled` 当未知字段丢掉；`.mcp.json`、`~/.config/mcp/mcp.json`、`mcp-adapter.json` 才是 adapter 原生格式（`disabled: true`、`excludeTools`）。修复：`McpService` 按文件方言写字段（Pi 文件写/删 `enabled`，原生文件写/删 `disabled`），读取时两种都认，启动时把用户级 Pi 文件里遗留的 `disabled: true` 改写成 `enabled: false`；`test/mcp-enabled-adapter-sdk.test.ts` 用打包的 adapter 实际验证被关掉的服务器不会启动。

症状二：在设置 › Zotero › 网页 API 保存密钥后，zotero-mcp / zotero-cli 的网页 API 请求全部 404，URL 是 `https://api.zotero.org/userss/<id>/…`。根因：Drone 往 process.env 注入 `ZOTERO_LIBRARY_TYPE=users`，MCP 子进程继承后交给 pyzotero，pyzotero 自己再补一个 "s"。修复：注入单数 `user` / `group`（`research/src/zotero-library.ts`），Drone 自己的读取方（`zoteroWebApiConfig`、对账 reconciler、网页 API 状态）两种拼写都认；`/zotero-setup` 生成的条目也显式写 `ZOTERO_LIBRARY_TYPE`。

## 五、工程纪律

### 绝不打印/提交 API key

`models.json` 用环境变量引用（`$AI_OPS_API_KEY`），key 由用户自持。

### 已开源：github.com/Jaxton07/drone

git remote 走 SSH（本机直连 github.com:443 不通）。`main` 有分支保护（PR + CI `check` 必过 + squash merge），Release 由 tag 触发（`.github/workflows/release.yml`）。

### ssh2 可选原生模块不能打进主进程 bundle（2026-10-03）

新增 ssh2 后，electron-vite 会顺带把 `cpu-features`/`sshcrypto` 的 `.node` 文件复制进 `out/main/chunks`。这些文件是在运行构建的 Node ABI 下生成的，electron-builder 随后重编译依赖树时不会替换已经打进 bundle 的副本，因此 `.app` 在载入主模块时会报 `NODE_MODULE_VERSION` 不匹配，窗口和 CDP 端口都不会出现。`electron.vite.config.ts` 必须把 `ssh2` 保持为 external，让打包阶段按 Electron ABI 和目标架构准备依赖；用实际 `.app` 的隔离首次启动冒烟验证，不能只看 `npm run build` 成功。

### 交互式 HTML 预览不能用 srcdoc / blob（2026-10-06）

`<iframe srcdoc>` 和 renderer 创建的 `blob:` 文档会继承宿主页面的 CSP（`script-src 'self' blob:`），图表 HTML 里的内联脚本因此全部被拦，用户以为「交互模式坏了」。可运行脚本的预览必须走独立的自定义协议 `drone-html://<token>/…`：响应头自带严格 CSP（允许内联脚本，`connect-src 'none'` 禁网），iframe 用 `sandbox="allow-scripts"` 且**不加** `allow-same-origin`；宿主 `index.html` 的 `frame-src` 只放行 `'self' drone-html:`，脚本即使把自身 iframe 导航到外网地址也会被宿主 CSP 拦下，不能借此外传数据。

## task_reconcile 不能用 book.revision 做并发校验

`reconcile` 在 await 验收器/文件检查期间，同一批并行工具调用（如 `set_status`）会保存并抬高 `book.revision`。若 reconcile 仍按开始时的 revision 校验，会抛 `stale-task-view` 并逼 agent 多绕几轮。reconcile 只确认任务仍在册且是同一个对象，再就地合并；UI 的 `command()` 仍保留严格 revision 校验。

## `npm run typecheck` 停在第一个出错的包（2026-10-09）

根脚本是 `npm run typecheck --workspaces && npm run check:pi`，第一个失败的 workspace 会让后面的包和 `check:pi` 全部不执行。backend 有一个报错时，desktop 里的类型错误一直没人看到。修完一个包的报错后要重新跑完整的 `npm run typecheck`，直到退出码为 0，不要只看上一次的输出。

## WebDAV 首个请求不能带 Basic（2026-10-09）

默认地址是 HTTP。首个请求若直接带 `Authorization: Basic …`，只支持 Digest 的服务端也会收到可还原的密码。传输层现在首个请求不带凭据，由 401 的 `WWW-Authenticate` 决定用 Digest 还是 Basic；改认证逻辑时保留这个顺序，并保持 `webdav.test.ts` 里“只有服务端要求才发送 Basic”的测试。


## 2026-10-12：路线摘要与临时目录测试

路线摘要的 `findIndex` 在全部节点已处理时返回 -1，应选择末节点而非回到第一步；路线节点状态仅是路由快照，不等于实际任务执行已完成。流程 `textPair` 的英文默认值是中文，新增固定文案必须显式填写英文。权限元数据测试不能假定 checkout 不在 `/tmp`；该测试只对自身 fixture 注入非临时区分类，其余临时区行为仍由真实分类测试覆盖。

## 2026-10-20：Pi 包更新回执不等于版本替换

`pi update npm:<name>` 可以返回成功，但在 Pi 1.1.0 的独立 HOME 中，managed package 目录仍可能保留旧 `package.json` 版本。市场验收必须同时读取安装目录版本；Drone `PackageService` 检测到版本未变时会用 unpinned source 重装，再把真实版本写入生命周期回执。若宿主领域源码改变，先运行 `npm run build:extensions -- --force`，再运行 `npm run check:extensions`，否则生成扩展的依赖时间戳会让检查失败。

## 研究包迁移：空 claims 与会话回执

自包含打包不等于保留证据语义。简化的内存 research_loop 曾允许空 claim_bindings 后 finalize；必须保留归档、读取回执与结构化 claim 的完整状态机。用真正的 SDK 会话验证空引用拒绝，并同时测共享扩展闭包、独立 event bus、相同 cwd/toolCallId 和单会话 shutdown。Pi SDK 的身份来自 sessionManager.getSessionId()；不得用 cwd 代替有效会话身份或把账本放到 process 全局。迁移后的源码位置检查应核对公开 /host 边界，而不是仍要求已删除的宿主实现路径。

安装包启动验收不能只用 `#root.childElementCount`：开屏 DOM 也会令它为真。等待 `#splash` 消失且 workbench-nav 可见后再截图，才能证明用户实际看到工作台；IPC 可用与完整研究交互验收仍需分别记录。

## 进程沙箱：连接失败不等于权限拒绝

`fetch("http://127.0.0.1:9")` 的 bad-port 错误不能证明禁网。使用父进程已验证可达的 HTTP 服务，断言子进程 `ERR_ACCESS_DENIED` 且服务端没有新增请求。Node 22/24 permission model 没有网络控制；正式 Electron 内置 Node 24 时必须拒绝加载沙箱。支持网络权限的运行时使用 `--permission`；`--allow-net` 为全网布尔授权，不能把 hostname 参数当域名白名单。Electron worker 必须设置 `ELECTRON_RUN_AS_NODE=1`。

## Zotero 临时条目验收：标题规范化与清理

Zotero Connector 会规范化英文标题大小写（本轮 `NOT A PUBLICATION` 被保存为 `NOT a PUBLICATION`）。临时条目身份应由唯一标记、DOI、标签和忽略大小写的完整标题共同核对；不能因逐字标题断言失败而误报未写入。清理必须只针对已确认的测试条目，带版本前置条件删除，再核对 key 404 和标记搜索为空。SDK 会话使用 `session.dispose()`；Pi 1.1.0 的 `ModelRuntime` 无 `dispose()`，验收驱动器不能调用不存在的方法掩盖原始错误。

### 分类关键词不能覆盖笔记的显式类型

`Library/Methods/mapping-tools.md` 曾因完整路径先匹配 tool 被算作软件。插件 worker 计数与最近分组应共享显式 type → 分类目录 → 无类型文件名的优先级；前端最近标签直接消费已有分组，不能再次按路径猜测。真实 worker 的关闭/重开回归与正式包旧索引验收同时覆盖此问题。


## 原生 Pi 任务产物回读不能依赖 Desktop 权限监听器

症状：已批准 task_plan、研究候选笔记也成功保存，但 task_reconcile 返回 file-unavailable，任务保持 partial。公开 pi-core 0.1.8 只有 Desktop 注册 drone:task-read-check 监听器，原生 Pi 没有接管者。

修复：core 0.1.9 候选增加所属会话的读取适配，每次核对当前 task.readRoots、session、cwd 和根目录真实路径；不跨会话缓存授权，Desktop 公告权限运行时时让原引擎接管。候选 SDK 回归同时覆盖拒绝、无 UI、撤权、独立 event bus 和读到一半切换上下文。

边界：`.pi/research-notes` 是内部候选资料，按现有私有路径规则不能作为普通交付文件的验收目标。完整工作流需通过实际 write 工具交付普通工作区文件，再由宿主读回；不能为了完成状态放宽私有路径规则。loader 成功或 reconcile 返回非错误并不意味着里程碑 completed。

### 外置 UI 样式不能只加选择器前缀

知识 UI 外迁后的正式安装包暴露了两类 CSS 污染：`@theme` 中同名自引用变量会遮蔽宿主继承的颜色；`@property --tw-*` 注册与 cascade layer 属于全局，给普通选择器加前缀无法隔离。插件需只引用宿主语义 token，并给生成的 Tailwind 属性与 layer 使用专属名称。回归应比较启用前、启用后、移除后的宿主 computed style，同时覆盖浅色/深色；只有组件 DOM 渲染通过不能证明样式隔离。插件侧复现与检查位于 `desktop-ui-pack/scripts/check-styles.mjs`。

## 2026-10-26：非聊天页面资源链接与聚合包 PDF 原生依赖

知识笔记复用 Markdown，点击链接会更新 resourcePreview；只在聊天分支挂载 ContextPanel 时，知识页面没有读者可显示。App 现在为非聊天视图挂载 PageResourcePreview，复用 ResourceSidebar；回归检查关闭、返回及聊天不重复展示。

聚合研究包只遍历 dependencies 时会漏掉 pdfjs 的 optionalDependencies，工作区提升的 Canvas 依赖掩盖干净安装问题。suite 顶层声明可选 Canvas，由消费者安装平台原生二进制；test:pdf 必须只安装 suite 和 SDK，并捕获 stdout/stderr、真实读取和渲染。源码加载或文本提取成功不能推导 GUI 已通过。

PDF Canvas 设置 max-width 时不可同时固定 CSS height；否则窄侧栏只压缩宽度。保留像素 width/height，CSS height 用 auto，让浏览器按固有比例缩放。

## 2026-10-26：插件关闭回执与 Node 读权限

锁定 Pi 1.1.0 的 `AgentSession.dispose()` 不发送 `session_shutdown`（1.7.0 复核仍不发送）。SessionEngine 必须先启动扩展关闭通知，同时启动 SDK abort，等待两者结束后才 dispose：关闭 hook 可能等待工具收到 AbortSignal，工具也可能等待关闭 hook 释放 UI 请求，串行等待任一方都会互等。即使某一步失败，也要完成其他清理并聚合错误；官方 ExtensionRunner 会把 hook 异常转为 onError，需在关闭期间订阅 session_shutdown 错误，不能仅检查 emit() 是否拒绝。会话关闭和应用退出都要等待整条链路；并发关闭共用同一次销毁。`packages/backend/test/session-shutdown-sdk.test.mjs` 用真实 SDK 工具回归两种依赖方向；worker 回收还须核对真实 PID，不能以 dispose 被调用替代退出回执。

Node permission 的目录读取授权会跟随包内数据符号链接。只校验入口 realpath 不够：新的 desktopRuntime 在启动前检查整个包的链接目标，拒绝包外链接。该检查仍依赖启动期间安装目录不被其他宿主流程改写；完整包不可变快照/安装代次属于 P6，不能将预扫描描述为解决任意并发文件替换。

UI 授权等待、配置落盘和进程清理都是异步阶段。停用/关闭先撤销调用资格，安装/配置变更维持转换屏障；替换实例要等待旧清理回执，不能因旧 token 已删就越过在途清理。失败仍向上报错并刷新真实存留配置；一个插件拒绝加载不能阻断其他插件。

## 2026-10-26：原生工具注册成功但生产能力筛选隐藏工具

P2 的打包知识 runtime 在实际 SDK 直接调度时通过，但正式 DMG 聊天的模型工具清单缺少两项知识工具。独立进程 native 注册只传 name/label/description/parameters，丢失了插件声明的 `drone` 元数据；生产 `CapabilityRuntime` 将未分类工具视为 external，知识能力激活时不会曝光它们。通用进程协议必须保留可选 JSON 元数据，让现有 `ToolManifest` 边界解析分类，不能靠硬编码工具名或关闭 lazy capabilities 修复。

artifact 回归现在同时启用真实 SDK、生产 CapabilityRuntime 与只读会话：断言知识分类工具实际进入 active tools，并令控制工具即使自报 `drone.readOnly=true`、仍因未知/write toolEffects 被 broker 拒绝。分类是曝光信息，不是文件或副作用授权。真实安装包仍必须在重建后复验。
# 受管工具可见不等于任务守卫允许执行

原生工具的 `drone` 分类元数据进入模型清单后，旧 task guard 仍只查领域 runtime 的工具登记表，可能把实际只读工具误判为需要 task_plan。守卫应读取当前真实 SDK 会话的官方 `ToolInfo.annotations.readOnlyHint`；受管 native 由 toolEffects 投影此值，unknown/write 明确覆盖为 false，不能被同名旧元数据或另一个会话污染。此提示只用于任务编排，实际能力授权仍经过 broker。回归需加载真实任务守卫并检查 toolResult.isError，不能只数工具卡或模型请求。

应用开始异步退出后，macOS `activate` 仍可能到达；如果再次创建窗口，会恢复已清理后端上的会话并出现空白/失效页面。退出、失败和已完成状态都必须禁止新建窗口，失败保留错误并允许明确重试退出。日志中的 `backend disposed` 仅指 session service，不能代替整个 Desktop cleanup、will-quit 和实际进程退出证据。

## 2026-10-27：候选插件与干净宿主检查

根 `pretypecheck/pretest/prebuild` 会从 v2 `plugins.lock.json` 下载、验证并 staging Release 资产。本地候选包的定向测试通过后，若锁仍指向旧版，下一次根命令会丢失新 host exports。插件先发布并验证 Release，再同步宿主锁、manifest URL 与 npm lock；安装前用 `fetch:plugins -- --prefetch` 验证资产并预热 npm cache。开发仅显式 `--worktree` 配合 `DRONE_PLUGINS_DIR`，不能证明锁定安装通过。

独立宿主 checkout 没有 sibling `drone-plugins` 或已忽略的沙箱二进制。默认 `npm test` 在 pretest 按既有 checksum lock 准备 Node runtime；公开 UI 包集成测试只接受 `check:public-plugin-host` 提供的真实安装目录，默认宿主测试保留空安装根与自包含 fixture 覆盖，不回退读取另一仓库源码。缺少外部包时该集成用例明确跳过，不能算公开包验收通过。


### Managed native 工具不能只传 name/description/schema

现象：包加载成功，但 outputSchema、namespace、executionMode 等标准字段消失，execute 的 onUpdate 永远是 undefined。原因：受限 worker 注册回执只提取基础四项，调用协议也没有 progress 消息。处理：显式传输标准 JSON 字段；不能序列化的 prepareArguments/prepareLoadout/renderCall/renderResult 在加载时报错；进度绑定尚未结束且未撤销的调用 ID，取消和迟到回调不得串给其他 attachment。`native-tool-protocol-sdk.test.mjs` 用真实 SDK/受限进程回归。普通第三方沙箱也需从两条 SDK 注册路径传入 observer，不能仅修改 worker；共享 `tool-progress.ts` 的进度边界 schema。不能借此切片宣布全 API 兼容。

### npm ci 不会清掉已从 workspace 删除的包内缓存目录

复用旧 checkout 验收任务包迁移时，`packages/tasks` 的已跟踪源码均已删除，但旧 `packages/tasks/node_modules` 空壳仍可能存在。根脚本的源目录删除检查因此会失败，而各 workspace 测试已通过。先核对该临时 checkout 的目录确实只剩旧依赖缓存，再清理这个缓存；不要修改门禁把真实源码残留当作通过。首次失败与完整重跑见 `native-plugin-owner-migration-2026-10-28.json`。这不是产品源代码修复，干净来源和缓存残留应分别记录。

- 扩展 UI 动作不能用普通 prompt 的未知 slash 回退：SDK 1.1 会把未注册命令当作模型输入。API 1.3 的 `sessions.command` 直接从当前 SDK runner 取 command/context 并调用 handler，缺失明确失败；handler 异常通过同一 runner 的 onError 诊断并向调用者失败。UI 卸载不等于 native owner 卸载，包设置到 native 生命周期的动态发现仍需独立接线。

### Discovery 的 closed 状态不能代替资源关闭

杀死 Docker CLI 并不保证 daemon 内的容器已停止。每次 runner 使用唯一容器名和 ownership label；取消、超时、关闭和 dispose 必须等待 CLI 退出，只删除 label 匹配的自有容器，再以成功的 daemon 查询确认精确名称不存在。inspect 非零可能是 daemon 故障，不能据此报告清理成功。`DiscoveryRunner.run` 以 `DISCOVERY_CLEANUP_FAILED` 保留无法验证清理的错误，插件 execute/close/dispose 必须继续拒绝；迟到的执行不能将 closed 恢复成 ready。

真实容器首次运行暴露 `--mount type=bind,...,rw` 无效，移除末尾 `rw`（bind 默认可写）后通过。验收不得依赖隐式拉镜像；本轮仅使用已缓存的 python:3.12-slim，`--pull=never`。本机出现 tag inspect 失败而 image ID inspect 成功的情况，保留失败并使用同一已缓存镜像的完整 ID 验证，未 pull 或 retag。完整 B5 UI 与正式安装包须单独验收。


### Optional tuple item 不等于兼容较短 IPC 参数数组

TypeBox 的 `Type.Tuple([... Type.Optional(...)])` 在此项目的运行时 Check 中仍拒绝原四参数调用。`PluginRuntimeContract.invoke` 的兼容合同显式使用四参数 tuple 与带 request ID 的五参数 tuple 联合；主进程 IPC 回归必须实际调用两个形状，不能只依赖 TypeScript optional 参数通过。取消传输只发送 request ID，AbortSignal 留在 renderer/main 各自的实际生命周期中。

### 隐藏 provider delta 后误报模型沉默

原生 delivery 投影会隐藏未经发布的 `message_update`。若 `ModelWaitMonitor.inspect` 位于投影之后，持续有 provider 事件的会话也会进入等待甚至被自动中止。活动计时必须在投影前读取事件类型；正文仍只经投影进入 reviewer、trace 和 UI。测试用显式 `NativeSessionDelivery` 关闭策略验证隐藏流量仍恢复等待，另验证普通会话不会因 `DRONE_KNOWLEDGE_DIR` 存在而隐藏流量。该定向 RED→GREEN 不替代真实安装包验收。

### 未发布 API 候选与 file: 依赖门禁

私有 API 1.3.0 在两仓库必须使用同一候选产物，不能指向另一个源码 checkout，也不能借此放行插件运行依赖。`scripts/plugin-api-dependency-policy.mjs` 只接受私有插件工作区根的 `devDependencies.@gyoungwe/plugin-api`，路径必须为本仓库 `vendor/gyoungwe-plugin-api-1.3.0-<8位源码前缀>.tgz`。双仓库 HEAD 已提交的普通文件须逐字节一致，归档内部包身份、宿主合同版本与 package-lock 的 resolved/version/SHA-512 均须吻合；符号链接、未提交或修改的产物不通过。其他 `file:`、`workspace:`、绝对/相对源码依赖继续失败。1.3.0 公开后改回公开版本并删除此迁移例外；本地候选门禁不代表 npm 已发布。

### channel-watch 恢复订阅一次性超时（原因未确认）

`4abdae43/253c47e` 的独立全量门禁首次在恢复订阅后的 2000ms 内未收到文件监听唤醒，backend 其余 1987 项通过。原失败日志保留；同目录定向完整文件 20 项通过，随后该用例 4 路并行共 20 次均通过，完整同源码重跑 backend1988/17 skipped、Desktop934/1 skipped、root25/25 通过。首次压力脚本曾使用重复 config 路径，在测试前退出，不能当作产品复现证据。没有修改生产代码、超时或断言；根因仍待稳定复现，完整重跑通过不代表已经修复。见 `native-plugin-ui-model-cohort-2026-10-28.json`。

后继 `93d2ad1f` 独立全测再次在此处失败。实际 watcher 与独立原生监听的 64 目录诊断复现了漏事件；原生差分探针还观察到只有目录名的事件。`ChannelWatcher` 后继改用共享 mtime/size 快照识别实际变化，原生提示触发快速扫描，现有 5 秒轮询在 watch 模式也运行；只报告变化文件，保留逐文件防抖与 stop/代次检查。扫描只忽略实际消失项，其他 IO 错误不被当作空目录。四项确定性回归覆盖目录提示、完全无提示、去重/停止、嵌套与符号链接忽略；生产默认对账间隔的 64 目录实测全部收到变化，独立原生监听静默的 11 例也被恢复。扩展集成测试等待窗口据此覆盖真实 5 秒对账与防抖，不再假设每次都有即时原生事件；原始失败仍保留，最终根门禁与安装包需另验。


### 直接调用 operation.execute 不能证明 IPC/运行时合同通过

模型评审的只读 `modelReviewInfo` 只接受 revision/id/hash/profile；写操作另外要求 acknowledged/autoApply。直接适配器测试忽略未用字段时看似成功，真实 packed owner 的 broker 会按 additionalProperties:false 拒绝复用写 DTO。回归必须跨真实 registry/worker 调用，并分别构造读 DTO 和写 DTO；不要放宽 schema 来让 fixture 通过。详见 `native-plugin-knowledge-model-command-2026-10-28.json`。

### Pi 1.1.0 abort 不会自动拦截迟到的 message_end 发布

真实 SDK 会 await subscriber/extension hook，所以持有 message_end 时 prompt、waitForIdle、abort 都等待；但已有 hook 迟到返回后，SDK 仍会公开并持久化它修改的正文。普通注册顺序也不能保证最后一个 hook。钉版 host-only delivery boundary 放在全部 SDK hooks 之后、公开/append 之前，再核对真实 run signal；取消/失败只保留安全 SDK envelope 与实际 toolCalls，dispose 后不再 append。源码与真实 RED→GREEN 见[机制回执](releases/native-publication-sdk-fence-2026-10-28.json)，完整 managed owner/consumer 尚未完成。

### 原生 SDK 的 dispose 不会代发扩展 shutdown

Pi 1.1.0 的 `AgentSession.dispose()` 只中止/失效内部运行时，不会发出 `session_shutdown`。独立 SDK 子进程若只调用它，扩展拥有的 writer lease 会留下，并正确阻止后继 writer。嵌入端必须执行公开 extensionRunner 的 shutdown 生命周期、abort、dispose，并收集 SDK onError；Drone 的 `SessionEngine.close` 已使用该顺序。不得通过 process exit 全局账本自动删除 lease，也不能把 SDK 吞下的 shutdown handler 错误记为成功。复现与真实交接见 P5 shared-owner 机器回执。

### 只读旧 owner 不能在交接后用缓存覆盖新 journal

旧 Discovery Domain 可先只读缓存 JSON，再等另一个 owner 完成写入并释放 lease。此时仅靠新取到的 lease 不能证明内存快照仍新鲜。迁移中的旧 journal 端口使用真正 JsonStore 的 `writeChecked`、原始字节 SHA 与回读；版本变化时明确要求关闭重开。新 UI 接管也必须保留唯一既有 projectId，混合 ID 拒绝；不能取第一条或重新生成 ID 后覆盖历史。

### 容器 runs 根不能分别 canonicalize 后当成授权根

如果 `workspace/runs` 已是指向外部的 symlink，分别对 runs 和执行子目录做 realpath 再比较包含关系，会把两个外部路径错误接受为工作区内。容器 runner 现在固定 canonical workspace，逐级创建并检查 runs 路径，拒绝任一 symlink/non-directory 并回读真实路径；不能在 realpath 失败后退回字符串路径。回归验证顶层和嵌套 symlink 都不会创建外部文件或启动容器。

## 2026-10-28 · SDK append 失败后的内存 phantom 与 reload

Pi 1.1.0 的 SessionManager 先把 append entry 加入内存，再写磁盘；Pi 1.7.0 写盘失败会把该条目从内存回滚（leaf 回到上一条），但 EISDIR 后 reload 仍复用这个 manager，下面的围栏照旧需要。不要从 reload 成功推断数据已保存，也不要继续 sendMessage 以 phantom leaf 为 parent 延长磁盘链。TaskApplication 必须 fail closed、保留最后 committed 诊断，真正从磁盘重开后验证；禁止 poke SDK 私有数组做假 rollback。extension 的 events.on 监听会在 invalidate 被解除，不能靠 bus listener 伪装跨 reload 持久状态。实际双入口反证和 S2 剩余边界见[TaskSession 证据](pluginization/native-plugin-task-session-actor-evidence.md)。

### 已安装 UI 构建产物不能写回其原生来源树

同包原生与 UI 共用完整包树 hash。把 esbuild 的 `dist/index.js` 写回已安装 UI 目录，会让宿主自己改变正在使用的原生来源，之前在 readCode 后重算 hash 的做法也不能建立稳定的代次。安装包 UI 现在按已验证 hash 编译到宿主 `ui-plugin-builds` 缓存；用户本地 UI 目录继续使用原目录 dist。回归比较编译前后完整树 hash、native/UI 描述对象身份与重新扫描后的 built 状态；这不授予新的文件权限，也不替代包级停用/卸载。

### 失败的 native abort 与清理必须保留停止屏障

停止流程并行等待真实 SDK abort 和 runtime 清理；`allSettled` 返回不等于关闭成功。必须先检查每项结果，再删除 stopping 记录。UI-only 配置变化也要等待之前失败的 UI 停止记录，不能只扫描仍然存活的 binding 后报告配置成功。原有重激活回归与新增 UI 配置回归均先实际失败；最小修复后 103 项 Desktop/IPC/preload/UI 联合通过。后继真实 SDK 会话在实际 abort 完成后注入回执失败，确认领域进程已退出；原屏障仍允许同包 UI alias 重绑。`stopping` 现在记录实际 source 身份和失败状态，`bind` 通过原失败停止 receipt 阻止同 `source.pluginId` 的所有 alias 重开，同时保持既有外层错误语义。实际 SDK 10/10、Desktop bridge/host 48/48 与 backend typecheck 通过；这项故障注入不代表完整 required-source publication 已验收。

## 2026-10-28 · 原生 input 的空字符串不等于取消

Pi 1.1.0 的 input 在 Enter 时提交原字符串，空串和两侧空格都是合法回答；取消才是 undefined。Desktop 的 trim() || undefined 与必填 text 曾改变 SDK 语义。普通输入必须保留原值，领域路径等解释由调用方处理；AskDialog 的可选 text 应明确提交空 customText，能力结果 schema 不得用 minLength:1 把合法空输入拒绝。真实 SDK、受限 worker 与表单点击证据见[会话问答](pluginization/native-plugin-session-questions-evidence.md)。

### 相同包内容不证明安装位置仍指向同一个来源

外层安装目录被换成指向字节完全相同副本的 symlink 时，仅重新计算 packageRoot 的完整树 hash 仍可能相同。运行时现在同时复验安装位置的 canonical root 与已声明 native 路径的真实入口；原生和 UI alias 都失效。声明入口消失后，本应用内重新扫描保留旧描述为 unavailable，供实际 selected-path 失败诊断使用，绝不从该记录激活代码；跨重启 required 期望和首次 loader 失败仍在后继接线。66 项发现/来源/聚合/UI 检查通过，正式安装包另验。

T555：不要在每个原生钩子上重读并哈希整个包树。管理器只在逐路径元数据与符号链接的真实目标均未变时复用 SHA-256；纳秒级 `ctime` 能检测大小不变、`mtime` 被恢复的普通写入，目录元数据能检测新增或移除。失效后仍哈希完整包树（含嵌套依赖），安装位置和已声明原生入口照常复验。不要用 TTL、仅看根目录 `mtime` 或异步 watcher 代替同步校验。

### 模型评审必须先验证同意，再消耗预览令牌

`pi-knowledge@0.3.0` 候选的公开评审 wrapper 曾在确认 acknowledged/autoApply 前消耗单次 preview，用户未同意就重试会收到 expired。canonical owner 内校验不能补救 wrapper 的提前副作用。先拒绝缺失的同意，再消费令牌；公开异步 API 保持 Promise rejection，不能让 forged/reused token 同步异常逃出调用方。原宿主 25 项令牌/拒绝/重用断言全部保留，最小修复已进入本批候选，最终整轮门禁另见回执。

### 纯清单测试不应加载 Electron 二进制

`filterContributions` 是纯 JSON 过滤；从 manager 导入会间接加载 Electron，在官方二进制下载失败时让纯数据测试提前退出。函数已原样提取到 `manifest-contributions.ts`，manager 与测试共用。纯测试通过不证明正式宿主可启动，Electron 安装与打包仍需独立检查。

## 2026-10-28：空 interception 不证明会话没有 required publisher

实际 SDK 可能在 import interception 之前跳过不存在的入口，catalog 也包含未被此会话选择的包。发布策略必须消费本会话实际有效选择与 loader 错误来源的完整宿主回执；空 interception 或全 catalog 均不能替代。`NativeSessionDelivery` 只在 host-only `confirmSelection` 后允许 ordinary，实际 run 起点锁定 required attachment/source，关闭/哈希变化不能释放已参与 guard 的运行。当前真实 SDK 切片 6 项、连同 fence/command 共 30 项通过；生产全来源确认和正式安装包仍未验收。

### SDK 忽略不存在的路径时，空 interception 不能证明没有发布策略

锁定 Pi 1.1.0 的资源解析会先忽略不存在的 settings/package entry，扩展导入拦截因此看不到失败来源。宿主专用 `hostExtensionSelection` 在实际 reload 开始即失效旧回执，完成时交付本次启用路径；仅该观察者存在时保留缺失 literal/glob/package 为不可解析选择。SDK 的资源排除规则仍生效，不从全安装目录推断本会话已选择什么。无观察者对照保持原 SDK 行为。未知来源在执行代码前拒绝，实际 SDK run 无法公开或持久化未验证正文；只明确排除后的后继 run 可恢复普通聊天。来源分类只在文件/清单读取边界捕获失败并记录关闭结果，内部逻辑错误继续抛出。真实 SDK 29 项与实际文件来源 52 项通过；整包动态启停、完整领域 consumer 和正式安装包继续验收。

## 2026-12-01：宿主替用户调插件工具只能走 ctx.executeTool，且目标工具须已激活

T678 让 `handoff_candidates` 在用户确认采纳后由宿主组装 Zotero 参数，经 Pi SDK 1.1.0 工具上下文的 `ctx.executeTool("research_zotero_save", params)` 发出：它走会话同一套校验、`tool_call` 钩子与权限检查，插件照旧在 `network.write` 时经宿主确认窗问用户。目标工具在本会话没激活（没装插件、能力未加载）时只回 `isError`，不抛错；此时必须保持候选待定、不记采纳，不能退回让模型自己调写工具。单元测试的假上下文要同时给 `cwd` 和 `executeTool`，否则研究笔记与 Zotero 两条路径都测不到。

## Node 内置 SQLite 与普通插件 worker

不要把 Node 的 FS permission 当作所有内置模块的文件访问隔离。普通 domain worker 通过官方 `--no-experimental-sqlite` 关闭该入口；实际 factory/worker 测试只验证 import 被拒绝。SQLite index resource 的兼容与更强隔离仍需独立验证，不能继承普通 worker 的通过结论。详见 [防御证据](pluginization/node-sqlite-worker-defense.md)。


## 插件调用的 guest 超时不应计算宿主等待

保留 15 秒 guest 执行预算时，要在真实 parent 的 host capability 审批/执行/清理期间暂停，仅按剩余预算恢复。不能重置全额预算，也不能暂停同进程其他会话的计时；resource disposal 必须关联自己的内部 parent invocation。实际 worker/fake-clock 回归见 [执行候选证据](pluginization/native-plugin-execution-capability-candidate.md#15-秒-guest-watchdog-后继)。

- required 交付不能在 event slim 后靠 JSON proof 恢复权限：先用实际 SDK 对象与已裁决来源投影，再交给 trace/UI。历史别名只来自 SDK 当前分支的真实 identity，copy/hash 不授 live proof。
- SDK JSONL 原方法同步，不能在其中偷偷返回 Promise；required 导出走独立 async host 入口。异步投影完成后必须在 write 前复查实际 source/leaf/idle/dispose，Map 缺少真实 assistant entry 关联时明确失败，不能输出 raw。

## 权限门控之后的 tool_call 参数改写

SDK 把同一个参数对象依次交给每个 `tool_call` 处理器，然后原样交给 `execute`；处理器按扩展加载顺序运行（先路径扩展，再内联扩展）。门控只是链中一环，排在它后面的扩展（含原生 guest 经桥接就地写回的 `input`）可以把已批准的写入改到项目外，直接调用和 `ctx.executeTool` 嵌套调用都一样。`makePermissionGateExtensions` 因此返回 `gate` 与 `finalCheck` 两个扩展：门控记录放行的参数对象及当时求值的文本，`finalCheck` 必须是会话最后一个扩展（`trust-loader` 用 `placeFinalPermissionCheckLast` 排序，子代理直接放在末尾），参数求值文本变化时对实际执行的参数重跑同一求值，门控没评估过的调用一律拒绝。只改写 `event.input` 引用（而非就地修改）不会影响执行，也不在门控的保护对象之内。回归见 `packages/backend/test/permission-final-args-sdk.test.mjs`。

`desktopLoaderOptions` 返回的 `extensionFactories`（沙箱代理）曾因对象展开顺序覆盖整个内置扩展列表、连同权限门控一起丢掉；现在由 `trust-loader` 合并进列表。

## native 会话创建时没有 live caller

`createNativeSession` 与扩展注册发生在宿主 `bindSession` 之前，此时 broker 没有 live caller，任何能力调用（例如读本包绑定）都会以 `Plugin capability has no live caller` 失败，扩展整体加载失败、工具消失，最终交付被关闭。依赖插件状态的决定（如知识包的子会话 `subagentPolicy`）要放到工具执行或 hook 里，用当时 host 提供的 caller 读取。另：只读会话（包括子代理子会话）里，未声明 effect 的 hook、工具与 `projection.finalize` 默认按 write 处理并被 broker 拒绝；确实只读的路径要显式声明 `read`，而 `required` 交付投影的 finalize 被拒绝会让该会话每条答案都显示 `Final delivery unavailable`。未信任项目的会话 broker 拒绝一切插件操作，不要往其中加载插件。

## 检查脚本经符号链接运行时静默通过（2026-11-06 记录）

Node 会解析主模块的符号链接并对 `import.meta.url` 做百分号编码，`process.argv[1]` 却保持原样。因此脚本用 `import.meta.url === \`file://${process.argv[1]}\`` 或 `resolve(process.argv[1]) === fileURLToPath(import.meta.url)` 判断是否被直接运行时，经符号链接（如 macOS 的 `/tmp`）的绝对路径调用会判为“不是主模块”：什么都不做并退出 0，看起来就是检查通过。`file://` 写法在路径含空格或中文时、以及在 Windows 上也同样不成立。脚本统一使用 `scripts/is-main-module.mjs` 的 `isMainModule(import.meta.url)`，`scripts/is-main-module.test.mjs` 会拦下新的手写比较。

## Windows CI 从未真正跑通（2026-10-29 记录）

宿主 CI 的 Windows 矩阵此前在取包/typecheck 阶段就失败，测试从未执行；发行版只有 macOS。修到能执行后暴露：插件构建脚本直接 spawn `node_modules/.bin/tsc`（Windows 需 `.cmd`），Windows checkout 的换行转换使从源码重建的插件 tarball 无法匹配锁哈希，以及 desktop `ui-plugins` 测试对路径别名（`RUNNER~1`）、文件权限位（0o666 vs 0o700）和符号链接的假设。现在锁定插件只在 Linux 从源码重建并校验，其他平台复验同一 tarball；Windows 的 static/unit/sdk/desktop job 设为 `continue-on-error` 仅作可见信号。要支持 Windows 发行，先修复这些测试与插件构建脚本，再去掉 `continue-on-error`。

## 受管插件的状态卡要等运行结束、在调用内等待

`session.notify` 在 SDK 运行期间（`isStreaming`，含 `turn_end`、`agent_end` 时）一律拒绝：运行中排队的会话消息会延长这次运行。受管插件把这个拒绝当成存储失败处理，就会把 TaskSession 隔离成 needs-reopen，之后每个操作都报 `Task storage failed; reopen the application from disk`。状态卡要在运行中暂存，到 `agent_settled` 再发（Pi 1.1.0 公开事件，触发时会话已空闲）。另外，broker 只在 hook、工具或命令执行期间借出能力，所以每次发卡都必须在该调用内 `await`；不等待的调用到达宿主时会以 `Plugin capability caller completed` 失败，效果相同。插件单元测试的假宿主要同时模拟这两条规则，否则只有 SDK 测试能发现（drone-plugins 71fd56a / #244；回归见 `packages/backend/test/plugin-provider-sdk.test.mjs` 与插件 `task-managed-adapter.test.mjs`）。

## `--allow-worker` 会让插件脱离 `--permission`（2026-11-07 记录）

在锁定的 Node 26.12.1 上实测：进程带 `--permission --allow-worker` 时，插件代码 `new Worker(code, { eval: true, execArgv: [] })` 建出的 worker 不再受文件权限限制，能读到沙箱外的文件（默认继承 execArgv 时仍被拒，所以只测默认情况会误判安全）。Node 自己也会打印 SecurityWarning。因此受管插件永远不加 `--allow-worker`；需要隔离的重计算（如 PDF 解析）由宿主每次新起一个同样受限、不开 worker 的一次性进程完成，见 `backend/src/plugins/pdf-text-capability.ts`。

## 受管插件的写审批与任务授权

受管插件的写调用默认每次弹原生对话框。不要为了让任务编排“能用”去缓存审批或让插件自报授权：插件自己的簿记（会话记录、私有状态）在能力上标 `approval: "own"`；一次任务授权只能由宿主 `task.grant.request` 签发（宿主解析目录、宿主渲染对话框、绑定 live 会话条目与当前安装来源），授权下仍需逐项确认的能力标 `approval: "always"`。写到已授权可写目录内的文本与新目录标 `"edit"`（宿主开着 `autoApproveProjectEdits` 时不问，关了照问；删除、移动仍是 `"always"`）；模型调用标 `"spend"`（插件在安装批准里声明并获批 `permissions.model: ["background-model-spend"]` 时不问）。插件的钩子事件（`native:event:*`）与结果收尾（`native:projection:finalize`）本身不问（宿主以 `approval: "own"` 调用，`eventEffects`/`finalizeEffect` 只定能力上限），真实动作由能力层把关；只读会话、未信任项目照旧拒写。新增写能力时必须决定它属于哪一类，缺省即“授权覆盖”。授权从不由插件返回值、JSON 记录或恢复数据产生，会话关闭、插件停用/升级即失效。详见[宿主任务授权](superpowers/specs/2026-10-29-host-task-grant-design.md)。

## Desktop `deep_research` token budget (2026-11-27)

`@gyoungwe/pi-research@0.4.1` defaults to 24,000 billed tokens if Desktop omits `breakerBudget`. It adds input, output, and cache-write tokens (not cache reads), starting with the assistant turn that calls `research_loop(action="start")`. The SDK fixture's first turn alone bills 27,100 tokens; the run becomes `stopped_by_breaker` and terminates before `research_summarize_run`, so summary review is never called. Long production prompts can also hit the default without the fixture's cache-write accounting.

Desktop supplies `maxBilledTokens: 500_000` in `packages/extensions/src/research-loop.ts` to leave room for longer, multi-specialist runs without disabling the breaker. Rebuild `.pi/extensions` with `npm run build:extensions -- --force` before running `packages/backend/test/knowledge-specialists-sdk.test.mjs`: the SDK test loads the generated adapter, not the TypeScript source.

## Offline baseline stalls at `created` on pi-research 0.4.1 (T559)

The native faux harness loads the standalone plugin, not the Desktop adapter. In 0.4.1, a successful `research_loop(action="start")` counts as a step and also as progress. The harness's `research_search_sources`, `research_read_source`, and `baseline_search_external` calls do not advance the tracked run gate automatically. Three consecutive steps without progress trip the stall breaker, even well below the token budget.

In the deep fixture, record the synthetic searches and inspect the two source references explicitly, after the corresponding tool calls. `research_answer_sources` still checks both session reads and returns its own `answerable` evidence packet; the tracked run only reaches `sources_inspected`. This is an offline fixture protocol, not a substitute for Desktop's observed receipts and structured completion. The v1 report's `completed` is an SDK harness stop label, not proof that the tracked run completed or avoided a breaker.

单独加载的 pi-research ≠ Desktop 组装。用 `node scripts/measure-desktop-research-baseline.mts --mode offline-faux --fixture fixtures/research-desktop-baseline.json --out .local/baseline-runs/desktop-offline.json` 测试 Desktop 的四扩展组合；v2 分开记录原生 gate、run、publication 和 stop，不与 v1 对比结果混用。

`--mode live-sdk` 的 `--base-url` 只允许本机网关（显式 HTTP 回环主机与端口），拒绝重定向；live 的调用顺序和终态不必与 faux 相同。

## 重新锁定插件后要单独跑 `check:extensions`（2026-11-17 记录）

修改 `plugins.lock.json` 后，内联 plugin-api/shared 输入的 `.pi/extensions/*.mjs` 可能过期；CI 会运行 `npm run check:extensions` 并失败，但本地常跑的 `lint/typecheck/test/build/check:arch` 不包含它（例：Drone #307）。重新锁定后单独运行 `npm run check:extensions`，过期时用 `npm run build:extensions -- --force` 重建，将 bundles 与 `.pi/extensions/.build-manifest.json` 作为独立的 `build(extensions)` 提交；plugin-api 改动后还要运行 `npm run check:plugin-api`。

## 强制重建后的 manifest 会被 Biome lint 拒绝（2026-11-17 记录）

`scripts/build-extensions.mjs` 用 `JSON.stringify(manifest, null, "\t")` 写 manifest，短数组的排版与 Biome 不同，导致每次强制重建后 `npm run lint` 都失败。T67 正在将脚本改为经 Biome 格式化；修复前或仍遇到此问题时，运行 `npx biome format --write .pi/extensions/.build-manifest.json`。

## 生成脚本经 stdin 调 Biome 可能挂住（2026-11-17 记录）

`scripts/generate-knowledge-ui-contract.mjs` 经无 `timeout` 的 `execFileSync` 调用 `biome format --stdin-file-path …`；在 `node_modules` 符号链接到主 checkout 的 git worktree 中，一次 typecheck/build 门禁曾卡在该子进程数小时，终止后重跑通过。门禁长时间无输出时，检查是否有 `biome format --stdin` 子进程；worktree 优先独立执行 `npm ci` 安装真实依赖，新生成器调用子进程时应传入 `timeout`。

## worktree 的 node_modules 符号链接会复用旧依赖（2026-11-17 记录）

worktree 的 `node_modules` 若是指向主 checkout 的符号链接，使用的就是主 checkout 的依赖，可能已经过期。例如旧 vendored `@gyoungwe/plugin-api` 缺少 `inheritedThinking`，会让 drone-plugins 的 pi-knowledge 构建在 `tsc` 阶段失败，也会让 Drone 强制重建扩展时产生产物漂移。修复时在 worktree 内真正执行 `npm ci` 安装独立依赖；Drone 随后还要运行 `npm run build -w @gyoungwe/plugin-api` 和 `npm run fetch:plugins`。

## 2026-11-19: Knowledge UI contract checks bound biome stdin hangs

The contract check can hang on biome stdin; `scripts/generate-knowledge-ui-contract.mjs` now bounds the formatter to 120 s with `SIGKILL` and piped stdio. If it trips, rerun `node scripts/generate-knowledge-ui-contract.mjs --check`, then look for a stuck biome daemon. Timeout errors name biome and the limit without printing the generated contract; other formatter errors propagate unchanged.

## 2026-11-19: 远程 runner 必须保持单文件

`packages/backend/resources/compute-runner/runner.py` 会被原样部署到远程主机，不能拆出 `cleanup.py` 之类的同级模块（远端没有对应的部署和校验）。它超过 400 行的结构限制，改它的工单必须写明文件大小豁免，否则 Codex 会按规则拆文件。

## 2026-11-19: 取消竞态与取消标记语义

runner 的 `cancel()` 在清理前写 `cancel-requested.json`；worker 发现子进程非零退出（或超时）且标记存在时记为 `cancelled`，不是 `failed`。清理后 `cancel()` 重新读取状态，已是终态就保留，避免用旧快照覆盖 worker 刚写下的结果。状态（`cancelled` 等）和清理证据（`cleanup.state`）是两回事：`cancelled` + `unknown` 是合法组合；判断能否安全收尾只看 `cleanup` 字段。测试不要断言“cancelled 当且仅当 confirmed”。

## 2026-11-19: Codex 沙箱里没有 `ps`

Codex 的 workspace-write 沙箱拦截 `ps`，进程清理走的是另一条路径。涉及进程清理的 Python 测试、`pgrep` 残留检查和取消测试循环必须在本机重跑后才算验收。

## 2026-11-19: vitest 在 backend 包内要用 `--configLoader runner`

在 `packages/backend` 里直接跑单个测试文件用 `npx vitest run --configLoader runner <file>`（本批工单的验收命令都按这个写法，回执与本机结果才能对上）。

## 2026-11-22: 组合根必须读宿主的存储账本，不能猜宿主的目录布局

`packages/backend/src/services/p5-host-composition.ts`（Z2）第一版把 P5 事实日志放在
`${userDataDir}/p5-facts.json`。但宿主的存储账本早已把它登记在 `${agentDir}/p5-facts.json`
（`storage/agent-entries.ts` 的 `agent-p5-facts`）。`createP5FactStore` 会校验路径与账本登记
一致，不一致就抛 "P5 fact storage registration does not match the journal" —— 在生产里这是
桌面启动即崩，不是"路径不对"。组合根现在从账本读路径，只有宿主没登记时才退回自己的目录。

单元测试之所以没抓到：fixture 的 `userDataDir` 和 `agentDir` 是同一个目录，两条路径相等。
**能区分两条路径的 fixture 才能证明这一点** —— 现在测试用两个不同的目录。

教训：**组合根是"宿主怎么放的"唯一权威，自己拼一个路径等于在猜测宿主的布局。**

## 2026-11-22: 新建 worktree 的完整环境清单

一个全新的 git worktree 要跑起测试，缺的东西比想象的多：

- `node_modules`（可从主 checkout 软链，但插件 API 包必须单独构建：`npm run build -w @gyoungwe/plugin-api`）
- `vendor/plugins/`（被 gitignore，必须 `npm run fetch:plugins`；旧 pi-core 会和 `plugins.lock.json` 对不上）
- `packages/desktop/plugin-packages/node_modules/`（内置包，由 `fetch:plugins` 顺带 stage；缺了它，
  `builtin-packages` 和一批 knowledge/zotero 测试会失败）
- `.pi/extensions/knowledge-worker.mjs`（由 `fetch:plugins` 从 pi-knowledge 复制）
- `packages/desktop/plugin-packages/node_modules/@gyoungwe/pi-core`（有些测试直接读这个路径）

缺任何一样，失败信息看起来都像代码坏了。**先分清"哪些失败是我的"和"哪些是环境缺件"，
再动手** —— 用干净树（stash 后）跑一遍同一个失败集合，是最快的分界。

## 旧的工单分支可能停在过期的 base 上（2026-11-22 记录）

`.local/tickets/blocked/` 里的工单带着创建时的 base 提交。工单所属的 worktree 分支
（如 `codex/T165-p5-batch-ports`）在之前一轮里被创建过，它仍指向旧 base（`77642593`），
而不是当前的 `origin/main`（`69ddfbf1`）。直接在那个 worktree 里写代码，测试会通过，
但 PR 会带着一堆与主线脱节的 diff。

开工第一步要确认三件事：`git rev-parse HEAD` 与 `origin/main` 的关系、工作区是否干净、
分支是否已经存在且指向别处。已经存在的分支用 `git reset --keep origin/main` 重放
（未跟踪的新文件不受影响，已跟踪的改动先 `git diff > patch` 备份再重放，
因为 `--keep` 在索引与目标不一致时会拒绝）。

重放后必须重跑全部门禁：base 上可能已经改过同一处的语义。本例中 T2 在
`df7bc4fc` 改了中止语义——中止的项目状态未知时，批次结果是 `blocked` 而不再是
`cancelled`，我按旧 base 写的断言因此失败。**测试期望过时和代码有 bug 长得一样，
先确认 base 上那个函数的当前规则。**

## 新增 JsonStore 必须引用字面量 storage id（2026-11-22 记录）

`packages/backend/src/storage/registry.test.ts` 会扫描每个 `new JsonStore(` 构造点，
要求它附近出现一个**字面量**的已登记 id（`"agent-..."` / `"desktop-..."`），
并统计构造点总数。用变量（`storageId: entry.id`）会让这条检查拿到 0 个 id 而失败。
新登记的条目还要同步 `packages/backend/src/storage/agent-entries.ts`，
并把该测试里的 site 总数 +1。总数是硬编码的，所以每加一个 JsonStore 都要改。

## 接口里的方法签名不能加 readonly（2026-11-22 记录）

`readonly` 只对**属性**和函数签名声明有效。写成

```ts
interface Ports {
  readonly jobOf(request: Request, source: Source): Job | undefined;
}
```

是 TypeScript 语法错误，biome 会报
`readonly modifier can only appear on a property or signature declaration`，
而且因为是解析错误，**同一个文件里的格式问题也会一起报不出来**——
先看最上面那条解析错误，别被后面一堆格式 diff 带偏。

正确写法是给参数和返回类型加 `readonly`，方法名本身不加：

```ts
interface Ports {
  jobOf(request: Request, source: Source): Job | undefined;
}
```

## 同名但形状不同的两个对象，别让比较函数吃错形状（2026-11-22 记录）

T164 里 `sameKey(binding, key)` 被两处调用：一处传存储的 `RerunBinding`，
一处传查找用的 `P5RerunBindingKey`（后者包着 `request` 而不是裸的 `requestId`）。
类型检查没抓住，因为形参被声明成了宽泛的结构；运行时报
`Cannot read properties of undefined (reading 'requestId')`。

比较函数应该只吃**两边都有的那几个字段**，调用前先把 key 投影成同一形状
（本例是 `keyOf(key)` 把 `key.request.requestId` 提成 `key.requestId`）。

## 插件层会遮蔽端口层的守卫（2026-11-22 记录）

`p5-rerun-lifecycle.ts` 在调用端口**之前**就自己短路了终态
（`terminal(accepted.run.status) ? accepted.run : await ports.status(...)`）。
所以一个「终态不被降级」的守卫写在端口里，经由插件的测试**根本碰不到它**：
插件先返回了，端口的代码从未执行。回滚端口的修复，测试照样全绿。

要验证端口自己的守卫，必须**绕过插件直接调用端口**：

```ts
const state = await ports.status(run, context);
expect(state.status).toBe("cancelled");
```

同理，「cancel 不降级终态」也要直接调 `ports.cancel(run, context)`，
并断言 compute 的 `cancel` 一次都没被调用。

## collect 之前必须先 reconcile（2026-11-22 记录）

`ComputeService.collect` 读的是**存储里**的作业状态，而这个状态要等
`compute.status` 触发 reconcile 后才更新。刚跑完的作业在存储里还是 `queued`，
直接 collect 会失败于 `Artifacts can only be collected from a succeeded job`——
这条错误信息完全误导人，看不出真正的原因是「状态还没同步」。

端口在 collect 之前先调一次 status，让状态落地，然后再收集。

## 测试夹具的 executor 必须是状态化的（2026-11-22 记录）

固定返回 `{ status: "succeeded" }` 的 executor 会让两件事测不出来：
cancel 永远无法生效（因为作业看起来已经成功），
「作业已终态」和「作业仍在运行」两种情形也无法区分。

让 executor 持有一个可变的 `remoteStatus`，cancel 时把它置为 `cancelled`，
这样 cancel 测试要显式地先让作业处于 running。

## 同一份 JSON 上的第二个 store 不共享订阅者（2026-11-22 记录）

事实日志的 `subscribe` 是**按实例**注册的，不是按文件路径注册的。
测试里另开一个 `createP5FactStore` 指到同一个文件，然后往它 append，
组合根持有的那个 store 收不到任何通知，交付机制永远不醒。

于是测试看起来「通过」了——它根本没触发交付。要让 append 唤醒交付，
必须写进**组合根自己的那个 store**：

```ts
const composition = createP5HostComposition(options, authority);
const facts = composition.facts;   // 不是另开一个 store
```

这个坑的危险之处在于它让守卫**看起来是有效的**：把 release 的修复回滚掉，
测试照样全绿。只有真正把写入接到组合根的 store 上，回滚才会让测试变红。

## 守卫在「产物恰好存在」时是无效的（2026-11-22 记录）

「真实产物缺失时报 NOT_RUN，绝不 PASS」这条守卫，在产物存在时是**测不出来的**：
把 `existsSync` 的判断改成 `continue`，测试照样全绿。

要让这条守卫可验证，就得让它对着一条**一定不存在**的路径也跑一遍：

```ts
it("reports NOT_RUN instead of passing when a real artifact is missing", () => {
  expect(() => {
    for (const path of [missingRuntime, shipped]) {
      if (!existsSync(path)) throw new Error(`NOT_RUN: ...`);
    }
  }).toThrow("NOT_RUN");
});
```

否则这条守卫只是一句注释：它读起来像门禁，实际上一旦失效没人会发现。

## 断言写在 textContent 上，守卫就是空的（2026-11-22 记录）

`textContent` 只有元素的**文本**，没有属性。所以

```ts
expect(html).toContain("installed-badge")   // html 是 textContent
```

断言的是「正文里出现了 installed-badge 这几个字」，而不是「挂载了一个
`data-testid="installed-badge"` 的元素」。宿主自己的默认渲染里没有这几个字，
于是这条断言在**贡献根本没挂载**时也会通过。

要断言 DOM 结构，用 `innerHTML`：

```ts
expect(html).toContain(`data-testid="installed-badge">${surface}`);
```

这条坑和「守卫在产物恰好存在时无效」是同一类：**断言比守卫弱**。
守卫失效时测试不报警，只因为断言问的问题更小。

## 渲染环境的选择会决定 zustand 读到什么（2026-11-22 记录）

zustand v5 的 `useStore` 在 SSR（`renderToStaticMarkup`）下走
`getServerSnapshot`，返回的是**初始 state**，不是当前 state。
所以在 node 环境里用 `renderToStaticMarkup` 渲染 store 驱动的组件，
读到的永远是初始值——看起来像「注册了但没挂上」。

需要 DOM 的组件断言要在 jsdom 下做。但 jsdom 有自己的 `Uint8Array` realm，
esbuild 的启动前置检查会失败：

```
Invariant violation: "new TextEncoder().encode("") instanceof Uint8Array" is incorrectly false
```

修法是把 Node realm 的 `Uint8Array` 装成全局：

```ts
globalThis.TextEncoder = TextEncoder;
globalThis.TextDecoder = TextDecoder;
globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as never;
```

注意 `Buffer.prototype.constructor` 是 `Buffer` 不是 `Uint8Array`，
要取它的原型再取构造函数。

## 清单里声明了，不等于有人接（2026-11-22 记录）

`drone.p5` 这个清单块接受六个字面量：`bytes`、`exportBundle`、`batch`、
`rerun`、`critic`、`delivery`
（`packages/desktop/src/main/ui-plugins/installed-p5-optins.ts:6`）。
解码器会认它们，值也对得上，但**只有 `bytes` 真的被任何 handler 读过**
（`packages/desktop/src/main/ui-plugins/p5-byte-runtime-capabilities.ts:174`）。

另外五个是被解码器收下然后丢掉的。插件声明了 `drone.p5.rerun = "request"`，
宿主照样什么也不给它——因为没有 handler 去读这个声明。

所以「解码器接受这个字段」和「这个能力可用」是两件事。写注册门禁文档时
必须按**能力**列，不能按**声明**列；否则文档会声称一个不存在的可用性。

## 补丁脚本断言了子串，却什么都没改（2026-11-22 记录）

验证守卫时用 Python 脚本回滚一行代码，脚本里是：

```python
old = "\t\t\t\t{masterOn &&"   # 四个 tab
assert old in s                  # 通过了
s = s.replace(old, new)          # 但文件里是三个 tab
```

`assert` 检查的是不带缩进的子串，所以**断言通过而替换没发生**。
测试全绿，回滚根本没落地——看起来像「守卫不承重」，实际是「守卫没被回滚」。

教训：`assert` 的条件和 `replace` 的条件必须**逐字符相同**，
或者改完立刻回读校验：

```python
open(p, "w").write(s)
assert new in open(p).read(), "the revert did not land"
```

回滚实验的目的是看测试变红；回滚没落地时，看到的绿色什么都不能说明。

## 一个 JSON 文件里的多项写入会互相覆盖（2026-11-22 记录）

P5 的 receipt 台账是一个 JSON 文件，里面每个 receipt 占一项。
`acceptReceipt` / `finishReceipt` 的写法是：

```ts
const before = await readSnapshot(storage.path);   // 队列外读
if (existing) return existing;                     // 队列外判断
return persistReceipt(storage, before, [...before.receipts, receipt], receipt);
                                                 // 队列内写
```

`JsonStore` 只串行化**写**。读在队列外，两个并发 accept 会读到同一份 `before`，
第二个写的 `next` 是基于旧列表构造的，写进去就把第一个 receipt 冲掉了。
更糟的是提交前的字节版本校验会发现台账变了，于是抛 `STATE_CONFLICT`；
而这个 requestId 又确实不在文件里，于是调用方把它当成冲突、
观察者转成 `PERSISTENCE_PENDING`——**effect 从没跑，receipt 也从没写**。

症状是测试挂死，不是报错：等待 `promise` 的那一行永远不 resolve。

修法不是重试。重试分不清「另一个 receipt 并发写进来了」和「文件被外部改了」——
重试会把外部修改覆盖掉。正确做法是让**读-判断-写成为临界区**：

```ts
function withLedgerLock<T>(path: string, operation: () => Promise<T>): Promise<T> { … }
```

锁按台账路径索引，进程内所有 store 实例共享，所以同一个文件上的两个 store 也会互斥。
锁**永远在 `JsonStore` 队列之前**拿，不能在之后——否则两个队列互相等待，死锁。

教训：只要一个 JSON 文件里存多项、每项的写都要「读全量 → 改一项 → 写全量」，
读就必须在写队列里面。「`JsonStore` 串行化了写」不等于「读改写是原子的」。

## 一个 `string` 字段被两层当成两种东西（2026-11-23 记录）

`approvalDetail` 从后端 capability handler 一路传到桌面审批对话框，全程是 `string`，
但**后端和桌面理解的不是一回事**：

- 后端 `runtime-capabilities.ts` 把它当**审批类别**，比如 `"application-state-write"`，
  用来标记「这是一次写」；
- 桌面 `runtime-host.ts` 把它当**给用户看的提示正文**，直接塞进对话框的 `detail`。

于是「一次写」在两层里长得不一样，谁都没错，合起来就是错的：后端以为桌面会解释这个类别，
桌面以为这是正文。改文案的人找不到地方改，改语义的人不知道会改掉对话框。

这次要接上审批文案时，暴露出来的是第三件事：**已批准的双语文案是一组四元组**
（`{title, summary, approve, deny}`），而 `showMessageBox` 的现成对话框是
`{title, message, detail, buttons}`——`summary` 对 `detail`，`approve`/`deny` 对 `buttons`，
但**标题没有对应位置**。硬塞只能塞一部分。

修法不是把 `approvalDetail` 改成联合类型。改成 `string | 结构体` 会波及
二十来处生产者、消费者和它们的断言。改成结构体又会让每个生产者都得造一个结构体。

做法是**加一个平行的可选字段**：原有的 `approvalDetail` 一字不改，
另加 `approvalReview`，类型是 `P5ApprovalReview`——**只有事实，没有文案**。
后端产出事实，桌面用自己那份已批准的文案表渲染。
字段一路走 `handler → broker → invocation → coordinator → approve`，全是后端进程内，
不跨 IPC，所以类型改动只落在后端几个文件里。

教训：一个 `string` 走了五层没人发现它有两种含义，是因为它**在两层都碰巧合法**。
凡是同一个字段在两端被解释成不同的东西，先把它拆成两个字段——
一个存机器读的事实，一个存给人看的文案，别让一个字符串同时当两种契约。

## 工作区里的构建产物被 gitignore，测试会神秘地失败（2026-11-23 记录）

在 `Drone-worktrees/<repo>-<T>` 里跑测试，150 个用例挂掉，日志里是
`Tool fixture_webdav not found`——插件明明发现了、运行时明明加载了，工具却没注册。
主检出跑同一个用例是过的，两个检出的源码逐字节相同。

差别不在源码，在**没进 git 的东西**：

- `packages/desktop/dist/`、`packages/desktop/out/`、`packages/desktop/plugin-runtime/`
- `packages/desktop/src/lan-web/dist/`、`packages/desktop/resources/research-skills/`
- `packages/desktop/plugin-packages/node_modules/@gyoungwe/*`（暂存的插件包）
- `vendor/plugins/`、`packages/plugin-api/dist/`

这些都被 `.gitignore` 排除，`git worktree add` 不会带过去。插件的宿主运行时、
暂存的包和 MCP 运行时资源都从这里加载，缺一个，插件就**加载了但没能力**——
比干脆加载失败更难查。

第二个坑更隐蔽：`node_modules` 通常是**软链到主检出**的。这样
`node_modules/@drone/backend` 指向的是主检出的源码，工作区里新加的
backend 类型在桌面端的 `typecheck` 里看不见，报的是
`Property 'x' does not exist on type 'y'`——像是类型写错了，其实是解析到了别的检出。
`@drone/*` 是工作区包，不能软链主检出，得软链工作区自己；
其余依赖仍然可以共用主检出的 `node_modules`。

教训：工作区跑出「源码明明一样、主检出却能过」的失败，先怀疑**没进 git 的产物**，
再查**模块解析到了哪一份**。这两样都不会出现在 `git status` 里，
`git status --ignored` 才能看到。

## `npm ci --ignore-scripts` 会悄悄拆掉 Pi SDK 的类型面（2026-11-24 记录）

新建 worktree 时为了快，用了 `npm ci --ignore-scripts`。结果 `typecheck` 在
`native-delivery.ts`、`session-engine/*` 里报一片 `TS7006`/`TS2339`，
错误信息指向 Pi SDK 的导出不存在，看起来像 SDK 版本对不上。

真因是 `postinstall: patch-package` 没跑。仓库给
`@earendil-works+pi-coding-agent@1.7.0`（升级前是 1.1.0）和 `thinking-orbs@0.3.1` 打了补丁；
补丁没应用，SDK 的类型导出就少了一截。

修法：worktree 里补跑一次 `npx patch-package`。

教训：`--ignore-scripts` 省下的十几秒，会换来一份**看起来像 SDK 坏了**的类型错误。
判断依据是错误集中在 SDK 的导出成员上，而 `package-lock.json` 没动过——
先确认 postinstall 跑没跑，再怀疑版本。

## 打包态的第一方包不在 asar 里（2026-11-24 记录）

写「从安装根扫描已安装包」时以为 `require.resolve` 的路径就够了。开发态成立，
打包态不成立：

- asar 里只有 `@gyoungwe/plugin-api`；第一方包在 `Resources/plugin-packages/node_modules`
  和 `Resources/pi-packages/node_modules`（`plugin-packages` 是 `plugins.lock.json` 里
  `builtin: true` 的只读内置，`pi-packages` 是 Pi 包运行时）
- backend 打包后在 `app.asar` 里，向上走模块链找不到 `Resources/`

所以根列表必须显式包含 `process.resourcesPath`（Electron 打包态才有，checkout 里没有）。
少了这一条，插件页在开发态全绿、打包后全部退化成 `unavailable`。

教训：凡是「从磁盘发现东西」的逻辑，都要问一句**打包后这个东西在哪**。
`process.resourcesPath`、`app.getPath("userData")`、`__dirname` 在打包态指向的位置
完全不同，不能只按 checkout 布局写。

## worktree 重建产物会把软链目标写进绝对路径（2026-11-24 记录）

在 `Drone-worktrees/` 里重建打包产物时，若 `node_modules` 是指向主检出的符号链接，
打包器会把依赖的真实位置写进产物的注释里：

```text
// ../../../../../Users/<user>/Documents/ChatGPT/drone-plugins/node_modules/typebox/build/...
```

原本是 `// node_modules/typebox/build/...`。这类差异在 diff 里会放大成几千行噪音
（pi-knowledge 一次重建是 2572 行，其中几乎全是路径前缀变化），而且它**不会让构建或测试失败**，
提交后就会污染下游仓库。

判断方法：重建后 `grep -c "Users/" <产物>`。已提交的产物应当是 0。

修法：在工作区里真正执行一次 `npm ci` 解除软链，再重建，产物就恢复成相对路径。
解除软链后 diff 会缩到真实变更量（同一例是 415 行）。

教训：工作区里重建产物后，先核对 diff 规模是否与源码改动量相称；
不相称时先查产物里有没有本机绝对路径，再决定要不要提交。
## 技能瘦身会改掉 WikiSkill 演化门禁的基线语义（2026-11-24 记录）

把 `.pi/skills/research-workflow/SKILL.md` 从 21 KB 拆成 3 KiB 索引加
`references/*.md` 子卡时，逐字检查发现三处「规则还在，但读它的地方变了」：

- **WikiSkill 演化门禁**：`research-wikiskill.ts` 的 `safetyChecks()` 只检查**候选
  文件**本身是否含 `local`/`evidence`/`parent`/`archive`/`claim`/`unverified`/`browser`。
  索引本身缺了 `unverified`，若有人基于瘦身后的索引起草候选，门禁会直接判
  "missing required safety concept" 拒掉——不是内容丢了，是校验面窄了。
- **演化基准打分**：`evaluateSkill()` 用 `pi --skill <file> --no-builtin-tools` 评测，
  被测模型**没有 read 工具**，跟进不了 `references/` 里的子卡。基线分会在拆分后
  变低，演化门禁的"不劣于基线"阈值也跟着漂。
- **安全门禁的语义**：常驻技能靠 `alwaysWith: research` 常驻，但 Pi 的
  `formatSkillsForPrompt` 只投 name/description/location，正文要模型自己 read；
  `extension.ts` 里 "Read only the selected SKILL.md and task-required references"
  是这条渐进披露路径的宿主侧表述。

教训：拆技能前先查**三处消费它的地方**——安全校验函数、基准评测、以及注入
上下文的提示构造。字面完整性检查只能证明「文本没丢」，证明不了「规则还在
生效路径上」。凡是「内容进子文档」的拆分，都要确认每个消费方要么会跟进子文档，
要么本来就只读索引。

打包侧无风险：`electron-builder.yml` 是整目录复制
`.pi/skills/research-workflow` → `research-workbench/skills/research-workflow`，
`references/` 随目录走，不会漏。
## 重复类型定义会让生成的公开契约长出 `Host*` / `Contract*` 消歧别名（2026-11-24 记录）

`packages/plugin-api/src/ui-wire.ts` 是生成的（`scripts/generate-knowledge-ui-contract.mjs`
按 `packages/plugin-api/scripts/knowledge-ui-contract.json` 的有限清单产出）。生成器给
**同名但来自不同文件**的类型加前缀消歧：plugin-api 拥有的加 `Contract`，shared 拥有的
加 `Host`。

所以已发布的 plugin-api 1.2.0 里有一批 `HostKnowledgeGraph`、`HostKnowledgeOverview`、
`HostKnowledgePage`、`HostWikiReviewItem`、`ContractKnowledgeReadRecord` 这样的名字。
它们**不是有意设计的对外 API**，而是 `packages/shared/src/knowledge.ts` 与
`packages/plugin-api/src/knowledge.ts` 各存了一份同名词条（`KnowledgeGraph`、
`KnowledgeReadRecord` 等 17 个）造成的。

删掉 shared 里的第二份定义后，别名自然消失——契约内容逐字不变，变的只是名字。
但这是**已发布包的导出表面变化**，属于破坏性变更。

判断这类去重是否安全，要看三件事：

- 用 TS Compiler API 做**双向** `isTypeAssignableTo`（单向会漏）。跨声明比较两个结构
  相同、泛型参数身份不同的接口（`A<T>` / `B<T>`）会得到 false，那是**假阳性**，不是
  真实差异——用最小复现确认过。
- 文本比较的"差异"要人工看：内联对象末尾多一个分号（`{ a: number; }` vs
  `{ a: number }`）在 TS 里是同一个类型。
- 生成物的前缀变化要用「剥掉前缀后逐条比对 body」来验证，而不是看 diff 长度。

另一个坑：`export type { X } from "..."` **不会**把 `X` 引入当前文件的作用域，同文件里
其他接口引用 `X` 会报 `TS2304`。要 `import type { X } from "..."` + `export type { X }`
两步；只写后者 Biome 会报 `noUnusedImports`。

教训：判断"能不能去重"之前，先查生成器/序列化器是否给这类重复起了消歧别名。重复定义
会把内部冗余泄漏成公开 API 表面，让"内部重构"变成"破坏性变更"。

## 用类型检查器断言「模块导出了哪些名字」既慢又看不见纯类型导出（2026-11-26 记录）

`packages/shared/src/barrel-shadowing.test.ts` 要钉住一件事：shared 的 barrel 从
`@gyoungwe/plugin-api/knowledge` 显式转发了 9 个名字，而这 9 个名字同时也能通过
`export *` 从宿主自己的 contract 模块到达。显式块优先，所以消费者拿到的是 plugin-api
的那份声明。

原来的写法用 `ts.createProgram` + `checker.getExportsOfModule` 求这个事实。两个坑：

1. **慢**。`origin/main` 上这个测试就要 4.4 秒，逼近 vitest 的 5 秒上限；本分支新增
   plugin-api 模块后直接超时。profiling 显示 `createProgram` 约 1.5–2 秒，
   `getExportsOfModule` 在 1178 个导出的 barrel 上单次 1.18 秒。
   改用语法层读取（`ts.createSourceFile` + 遍历 `ExportDeclaration` 的具名导出）
   只花 5 毫秒。

2. **看不见纯类型导出**。改写时先用了 `keyof typeof PluginKnowledge` 来断言「plugin-api
   确实提供了这 9 个名字」——但 `typeof` 拿到的是**值**导出空间，这 9 个名字全是
   `export type`，一个都不在里面。断言通过却什么都没证明。
   正确写法是在**类型位置**逐名引用：`expectTypeOf<PluginKnowledge.VersionedRecord>()`。
   少一个声明就是编译错误，比任何运行时断言都强。

教训：`typeof` 一个模块类型只覆盖该模块的值导出。模块只导出类型时，`typeof M` 的
`keyof` 是空的或只含常量；「检查模块提供了某个类型」必须用类型位置引用，不能用
`keyof typeof`。

另一个坑：改写这类测试要证明它**还能失败**。做法是把 barrel 的显式转发块删掉再跑一次，
确认报出 9 个缺失，然后按字节还原。

## worktree 里复用的 node_modules 会让类型检查读到主检出的源码（2026-11-26 记录）

`git worktree` 出来的检出默认没有 `node_modules`，惯例是从主检出软链一个过去：
`ln -s ~/Documents/ChatGPT/Drone/node_modules node_modules`。问题在于 npm workspace
在仓库根建的 `node_modules/@drone/shared → ../../packages/shared` 是**相对**软链，
而整个 `node_modules` 目录本身指向别处时，相对软链会相对**真实路径**解析，于是
`@drone/shared` 落到主检出的 `packages/shared`，而不是当前 worktree 的。

症状极具迷惑性：类型检查报 `@drone/shared` 没有导出 `KnowledgeInvoke`、`FIRST_PARTY_PACKAGES`，
而当前 worktree 的 `packages/shared/src/ipc.ts` 里明明有。TS 读的确实是另一个目录的源码。

排查这类「符号不存在但源码就在眼前」的错误，第一步是 `readlink -f`（或 `realpath`）
确认解析路径，而不是改代码。修法是让 worktree 有自己的 `node_modules`：删掉软链，
在该 worktree 里真跑一次 `npm ci`。代价是时间和磁盘，收益是类型检查和测试读到的是
同一份代码。

配套的坑：`npm ci` 会因为依赖声明与 registry 不一致而失败。插件包若声明了尚未发布的
私有版本（例如 `@gyoungwe/plugin-api@^2.0.0` 而 2.0.0 还在 vendor 的 tarball 里），
`npm ci` 会报 ETARGET。解法是让消费方指向 workspace 内已有的版本，而不是去 registry 找。

教训：worktree 里的环境问题会伪装成代码缺陷。动代码之前，先证明报错与代码无关——
把 base commit 放进另一个 worktree 跑同一条命令，逐字比较错误集合。

## 给工作区补产物时 `cp -R` 进已有目录会嵌套（2026-11-23 记录）

补 gitignore 的产物时，`cp -R <主检出>/vendor <工作区>/vendor` 在目标目录**已经存在**时，
会把源目录整个拷成 `<工作区>/vendor/vendor`，真正要用的 `vendor/plugins` 依然缺失，
测试报 `ENOENT ... vendor/plugins/pi-knowledge`——看起来像代码把路径算错了。
`.pi/` 同理会变成 `.pi/.pi/`，里面的 `knowledge-worker.mjs`、`npm/package.json`
都在错的位置。

补产物要拷目录的**内容**（`cp -R 源/. 目标/`）或逐个文件拷，拷完用
`diff -rq <主检出>/.pi <工作区>/.pi` 对一遍；`git status` 里冒出 `?? vendor/vendor/`
这类未跟踪目录就是信号。

## 只在「启用开关」处审批，覆盖不到内置包（2026-11-23 记录）

安装期的凭据与网络策略审批，最自然的位置是插件的启用开关。但内置包（如 pi-research）
**默认开启**、从不经过启用开关；功能上线前就已启用的包也一样。只在开关处问，
它们会一直拿不到批准——要么静默降级（拿不到宿主保管的 Zotero key），要么静默停用，
两者都违反「拒绝 = 不启用，且不能悄悄失效」（D-CRED-2）。

所以审批有三个入口：打开开关时、主窗口首次显示时（内置包与已启用的包）、
安装或更新包之后；同一时刻只弹一个框。未批准的包不运行，设置里显示为未启用。

## 工作区里的软链 node_modules 会让构建产物带上别的检出路径（2026-11-23 记录）

历史 v1 重锁曾要求重建 tarball；当前 v2 只采用已验证 Release 资产的源提交与 SHA-256，禁止用本地重建代替。以下保留为显式 `--worktree` 开发构建的路径漂移教训。把主检出的
`node_modules` 软链进工作区后重建，`esbuild` 会把**解析到的绝对路径**写进
`dist/*.mjs`，于是同一个源码在主检出和工作区打出**字节不同**的产物，
`build-manifest.json` 随之漂移上千行——看起来像改了代码，其实只差一个路径。

修法：把主检出的 `node_modules` **复制**进工作区（不是软链），在干净依赖下
重建；重建后 `diff -rq` 对一遍产物，应当逐字节相同。

当前重锁要核对 Release tag 的源提交、资产元数据、`SHA256SUMS` 和下载字节 SHA-256；npm lock 的 URL 与 SHA-512 SRI 也必须对应同一压缩资产。冷下载与离线复用均需验证，本地重建哈希不能替代这些证据。


## 2026-11-26 · 扩展重建的字节增长与行数棘轮

`check-bloat` 将本次变更中已追踪的顶层 `.pi/extensions/*.mjs` 视为一批，按所选快照相对 `HEAD` 汇总物理行差与字节差。整批无二进制内容、总行差 ≤ 0 且总字节净增 ≤ 50 KiB 时，允许个别 bundle 增加行数或字节数；超限时门禁逐个报告批次成员（包括缩小或删除的文件）。已删除的产物在所选快照中按零行零字节计算。`--staged` 按 index 核算整批。新增扩展产物一律拦截，`dist/`、`ui/bundle.js`、`ui/styles/generated.ts` 与子目录产物继续执行 50 KiB 字节棘轮。业务净减只计算业务源码，因此仅改门禁会在 `--require-net-decrease` 下报 `[业务净减未达标]`。


## 2026-11-30 · 交接签名要注入钥匙串；交付闸门是流程闸门（T666）

**测试**：宿主签名密钥由组合根注入 `safeStorage` 形状的 protector（`hostKeyProtector` / `BotRuntime.keyProtector`）。纯 Node、CLI 和测试里不注入就等于没有钥匙串：分析与审核两个 bot 被当成草稿（不进子智能体列表，派活报 `bot-keychain-unavailable`），分析结果一律不交付。测试要用这两个 bot 时注入 `test/fixtures/test-keychain.ts`，并给 `keyDir` 一个临时目录；不要为了让测试过而放宽「没有钥匙串就拒绝」。

**口径**：签名挡得住在 Drone 之外随手改交接记录（改结论、作者、摘要、删历史、抄签名、删签名、整份删记录、把别的记录复制成这份的文件名、在本进程运行期间换回旧版本）。它挡不住会先解出密钥再重签的进程：未加固的安装包上，同一用户的进程能借 Drone 的可执行文件调用钥匙串解密（T666 第 0 步实测），Windows 的 DPAPI 对同一用户的进程不设防；重启之后把同一份记录较早的有效版本换回来也挡不住（重放锚只在内存里）。注释和文案不要写成「模型无法伪造」。

## 2026-11-30 · 「已处理」只有一个标记；重置签名密钥（T671）

**一个标记**：回报类等你定的事（卡住带问题、有疑点）的「已处理」只存在交接记录的 `handled:{at,submittedAt}` 里（宿主签名覆盖）。晨间简报的 `resolveDispatchTask` 有交接记录时写进这里，`catchUp()` 按它过滤；任务书卡的 `markHandoffHandled` 写同一个字段，晨间简报跟着 `onHandoffChanged` 重读。分派任务行的 `resolved` 只用于留存清理和交接记录已被清掉的情况，不要再拿它当第二份「已处理」。不要把「已处理」放回 localStorage。

**重置签名密钥**：`HostSigningKey.reset()` 只在钥匙串可用、密钥文件打不开时换新密钥；密钥正常或没有钥匙串时只回报状态。同时到达的重置合成一次（双击不会生成两把）。重置会让所有已有记录变为无法核对（交接记录、以后用同一把钥匙的跨启动确认），要交付的分析结果须重新复核；这是预期代价，不要做「旧钥匙兜底核对」。进程在删旧文件后被杀：下次启动没有密钥文件，照常生成新的。

## 2026-12-02 · 回复全变成「could not be verified for delivery」：先查插件是不是装了两份

**症状**：每轮最后只剩 "This response could not be verified for delivery…"，助手消息带 `errorMessage: "Final delivery unavailable"`，工具步骤照常跑、最终答复被中止；日志只有 "Host final delivery failed; assistant output suppressed."（SDK 不透出原因）。

**原因**：`pi-knowledge` 声明 `deliveryProjection: "required"`，`NativeSessionDelivery.policy()` 要求所有选中扩展都能核对来源。`settings.json` 里装着 `npm:@gyoungwe/research-suite` 时，它在自己 `node_modules` 里又带一份 `pi-core / pi-knowledge / pi-research` 并注册为扩展；这几份核对不到，被判 `unconfirmed`，整轮策略直接 `closed`，每次 `finalize` 抛 "Native delivery policy is unavailable"。

**处理**：从 `~/.pi/agent(-dev)/settings.json` 的 packages 去掉 research-suite（三个插件顶层已单独受管）。排查同类问题时在 `NativeSessionDelivery.start()` 临时打印 `policy` 与 `selected` 各路径的 `kind`，看哪条是 `unconfirmed`；不要为了让回复出来放宽「来源未确认就关闭交付」。

## 2026-12-02 · 无归属的系统对话框会卡住整个主进程；授权放宿主独立窗

**症状**：调试端口（`--remote-debugging-port`）连上但不回任何数据，渲染层心跳停在某一分钟，CPU 为 0；屏幕上开着一个没有挂在窗口上的系统确认框。

**原因**：macOS 上 `dialog.showMessageBox(options)` 不带父窗口时是整个应用模态（runModal），主进程的事件循环停在对话框里，直到用户作答；CDP、IPC、心跳全部等它。带父窗口的 `showMessageBoxSheet` 是 sheet，不阻塞。

**做法**：安全边界上的确认（插件任务授权、策略授权、远程计算确认）一律走 `showHostPromptSheet`（宿主独立窗：无 preload、关 JS、nonce 链接作答），挂在当前主窗口并与其它宿主对话框排队；确实没有窗口时按取消处理，不要退回无归属系统框。
