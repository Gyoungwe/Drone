# 历史坑点归档 04（按时期分卷 #1）

> 返回主索引：[../PITFALLS.md](../PITFALLS.md)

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

## task_reconcile 不能用 book.revision 做并发校验

`reconcile` 在 await 验收器/文件检查期间，同一批并行工具调用（如 `set_status`）会保存并抬高 `book.revision`。若 reconcile 仍按开始时的 revision 校验，会抛 `stale-task-view` 并逼 agent 多绕几轮。reconcile 只确认任务仍在册且是同一个对象，再就地合并；UI 的 `command()` 仍保留严格 revision 校验。
