# Drone 踩坑记录（当前高频索引）

> **说明**：原 122 KiB 历史记录已按主题与时期拆分为 `docs/pitfalls/` 分卷（每卷 ≤ 12 KiB），本文件仅保留当前 `v0.39.0` / `Pi SDK 1.8.0` 周期内高频有效的条目与分卷索引。新踩坑条目如使本文件接近 12 KiB，请将过期条目归档至最新分卷。

## 历史分卷索引

| 分卷 | 覆盖范围 | 条目数 |
|---|---|---:|
| [01-pi-sdk-integration.md](pitfalls/01-pi-sdk-integration.md) | Pi SDK 集成 | 1 条 |
| [02-renderer-react.md](pitfalls/02-renderer-react.md) | Renderer / React | 1 条 |
| [03-build-compute-engineering.md](pitfalls/03-build-compute-engineering.md) | 构建打包、Compute B3 与工程纪律 | 3 条 |
| [04-archive-part-1.md](pitfalls/04-archive-part-1.md) | （按时期分卷 #1） | 13 条 |
| [05-archive-part-2.md](pitfalls/05-archive-part-2.md) | （按时期分卷 #2） | 11 条 |
| [06-archive-part-3.md](pitfalls/06-archive-part-3.md) | （按时期分卷 #3） | 1 条 |
| [07-archive-part-4.md](pitfalls/07-archive-part-4.md) | （按时期分卷 #4） | 8 条 |
| [08-archive-part-5.md](pitfalls/08-archive-part-5.md) | （按时期分卷 #5） | 15 条 |
| [09-archive-part-6.md](pitfalls/09-archive-part-6.md) | （按时期分卷 #6） | 14 条 |
| [10-archive-part-7.md](pitfalls/10-archive-part-7.md) | （按时期分卷 #7） | 7 条 |
| [11-archive-part-8.md](pitfalls/11-archive-part-8.md) | （按时期分卷 #8） | 6 条 |

---

## 2026-12-08 · Electron 45.6.1 / Local Laya / 隐藏 PDF 渲染窗口隔离

- **Electron 45.6.1（Chromium 156）**：前端原生特性基线以 `.mwgrc`（`limited` + `allowVolatileFeatures`）为准；升级后注意保持 `modern-web-guidance` 钩子提示与原生 `<dialog closedby>` / Top Layer 语义一致，不引入旧内核 polyfill。
- **Local Laya（`laya-local`）**：本地决策模型在独立子进程 `laya-local-worker.mjs` 运行；打包态须通过 `electron-builder.yml` 的 `extraResources` 将 `@huggingface/tokenizers` 与 `laya-worker/` 随包分发（ORT tarball 不自带 tokenizer），且未安装/未就绪时必须 fail-open 返回 `local-not-installed` 退回主链，不阻塞对话。
- **隐藏 PDF 渲染窗口隔离（`pdf-render-bridge.ts`）**：`pi-research:render-pdf-pages` 须使用 `show: false`、`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true` 的专用隐藏窗口及独立受限会话渲染本地 PDF，严禁复用主窗口或开放外部网络访问，渲染完成后及时释放句柄。

## 2026-12-02 · 无归属的系统对话框会卡住整个主进程；授权放宿主独立窗

**症状**：调试端口（`--remote-debugging-port`）连上但不回任何数据，渲染层心跳停在某一分钟，CPU 为 0；屏幕上开着一个没有挂在窗口上的系统确认框。

**原因**：macOS 上 `dialog.showMessageBox(options)` 不带父窗口时是整个应用模态（runModal），主进程的事件循环停在对话框里，直到用户作答；CDP、IPC、心跳全部等它。带父窗口的 `showMessageBoxSheet` 是 sheet，不阻塞。

**做法**：安全边界上的确认（插件任务授权、策略授权、远程计算确认）一律走 `showHostPromptSheet`（宿主独立窗：无 preload、关 JS、nonce 链接作答），挂在当前主窗口并与其它宿主对话框排队；确实没有窗口时按取消处理，不要退回无归属系统框。

## 2026-12-02 · 回复全变成「could not be verified for delivery」：先查插件是不是装了两份

**症状**：每轮最后只剩 "This response could not be verified for delivery…"，助手消息带 `errorMessage: "Final delivery unavailable"`，工具步骤照常跑、最终答复被中止；日志只有 "Host final delivery failed; assistant output suppressed."（SDK 不透出原因）。

**原因**：`pi-knowledge` 声明 `deliveryProjection: "required"`，`NativeSessionDelivery.policy()` 要求所有选中扩展都能核对来源。`settings.json` 里装着 `npm:@gyoungwe/research-suite` 时，它在自己 `node_modules` 里又带一份 `pi-core / pi-knowledge / pi-research` 并注册为扩展；这几份核对不到，被判 `unconfirmed`，整轮策略直接 `closed`，每次 `finalize` 抛 "Native delivery policy is unavailable"。

**处理**：从 `~/.pi/agent(-dev)/settings.json` 的 packages 去掉 research-suite（三个插件顶层已单独受管）。排查同类问题时在 `NativeSessionDelivery.start()` 临时打印 `policy` 与 `selected` 各路径的 `kind`，看哪条是 `unconfirmed`；不要为了让回复出来放宽「来源未确认就关闭交付」。

## 2026-12-01：宿主替用户调插件工具只能走 ctx.executeTool，且目标工具须已激活

T678 让 `handoff_candidates` 在用户确认采纳后由宿主组装 Zotero 参数，经 Pi SDK 1.1.0 工具上下文的 `ctx.executeTool("research_zotero_save", params)` 发出：它走会话同一套校验、`tool_call` 钩子与权限检查，插件照旧在 `network.write` 时经宿主确认窗问用户。目标工具在本会话没激活（没装插件、能力未加载）时只回 `isError`，不抛错；此时必须保持候选待定、不记采纳，不能退回让模型自己调写工具。单元测试的假上下文要同时给 `cwd` 和 `executeTool`，否则研究笔记与 Zotero 两条路径都测不到。

## 2026-11-30 · 安装包开了 Electron fuses

`electron-builder.yml` 的 `electronFuses` 关了 `runAsNode`、`enableNodeOptionsEnvironmentVariable` 和 `enableNodeCliInspectArguments`，开了 asar 完整性校验和 `onlyLoadAppFromAsar`（T668）。打包后的 Drone 因此有以下表现：

- 不能把 Drone 本体当 Node 用：`ELECTRON_RUN_AS_NODE=1 Drone -e …` 会启动一个普通窗口。宿主的子进程必须用 `pluginRuntimeExecutable(runtimeDirectory)` 返回的 `Resources/plugin-runtime/node`，不能用 `process.execPath`，否则只在开发态能跑。
- 忽略 `NODE_OPTIONS` 和 `NODE_EXTRA_CA_CERTS`，启动时还会把这两个变量从自身环境里删掉，所以它起的子进程（agent 的 bash、npm、MCP 服务）也拿不到。要给打包态加代理 CA，用 `DRONE_EXTRA_CA_CERTS` 代替（指向 PEM 文件的绝对路径）：宿主启动时把证书并入默认信任，再把 `NODE_EXTRA_CA_CERTS` 设回同一路径给子进程（T683）；P7 验收的 `P7_PROXY_CA` 也改由它传。
- 不开 Node 调试器：`--inspect` 不生效，`SIGUSR1` 按默认动作直接结束进程。Chromium 的 `--remote-debugging-port` 不受 fuse 管，打包验收仍然可以用它。
- 改动 `app.asar` 的任何一个字节，启动时会报 `ASAR Integrity Violation` 并退出；asar 外的文件不在校验范围内。

`afterAllArtifactBuild` 钩子 `scripts/verify-desktop-fuses.cjs` 会读回 fuse，与配置不符时让打包失败。在工作区打包前，要把软链到主检出的 `node_modules` 换成复制品（见下文「软链 node_modules」一节），否则 electron-builder 找不到传递依赖，asar 会缺包，应用启动时停在主进程报错的弹框上。还要设 `CSC_IDENTITY_AUTO_DISCOVERY=false`，否则它会自动选中本机钥匙串里的开发者证书去签名。

## 2026-11-30 · 交接签名要注入钥匙串；交付闸门是流程闸门（T666）

**测试**：宿主签名密钥由组合根注入 `safeStorage` 形状的 protector（`hostKeyProtector` / `BotRuntime.keyProtector`）。纯 Node、CLI 和测试里不注入就等于没有钥匙串：分析与审核两个 bot 被当成草稿（不进子智能体列表，派活报 `bot-keychain-unavailable`），分析结果一律不交付。测试要用这两个 bot 时注入 `test/fixtures/test-keychain.ts`，并给 `keyDir` 一个临时目录；不要为了让测试过而放宽「没有钥匙串就拒绝」。

**口径**：签名挡得住在 Drone 之外随手改交接记录（改结论、作者、摘要、删历史、抄签名、删签名、整份删记录、把别的记录复制成这份的文件名、在本进程运行期间换回旧版本）。它挡不住会先解出密钥再重签的进程：未加固的安装包上，同一用户的进程能借 Drone 的可执行文件调用钥匙串解密（T666 第 0 步实测），Windows 的 DPAPI 对同一用户的进程不设防；重启之后把同一份记录较早的有效版本换回来也挡不住（重放锚只在内存里）。注释和文案不要写成「模型无法伪造」。

## 2026-11-30 · 「已处理」只有一个标记；重置签名密钥（T671）

**一个标记**：回报类等你定的事（卡住带问题、有疑点）的「已处理」只存在交接记录的 `handled:{at,submittedAt}` 里（宿主签名覆盖）。晨间简报的 `resolveDispatchTask` 有交接记录时写进这里，`catchUp()` 按它过滤；任务书卡的 `markHandoffHandled` 写同一个字段，晨间简报跟着 `onHandoffChanged` 重读。分派任务行的 `resolved` 只用于留存清理和交接记录已被清掉的情况，不要再拿它当第二份「已处理」。不要把「已处理」放回 localStorage。

**重置签名密钥**：`HostSigningKey.reset()` 只在钥匙串可用、密钥文件打不开时换新密钥；密钥正常或没有钥匙串时只回报状态。同时到达的重置合成一次（双击不会生成两把）。重置会让所有已有记录变为无法核对（交接记录、以后用同一把钥匙的跨启动确认），要交付的分析结果须重新复核；这是预期代价，不要做「旧钥匙兜底核对」。进程在删旧文件后被杀：下次启动没有密钥文件，照常生成新的。

## `npm ci --ignore-scripts` 会悄悄拆掉 Pi SDK 的类型面（2026-11-24 记录）

新建 worktree 时为了快，用了 `npm ci --ignore-scripts`。结果 `typecheck` 在
`native-delivery.ts`、`session-engine/*` 里报一片 `TS7006`/`TS2339`，
错误信息指向 Pi SDK 的导出不存在，看起来像 SDK 版本对不上。

真因是 `postinstall: patch-package` 没跑。仓库给
`@earendil-works+pi-coding-agent@1.8.0`（升级前是 1.1.0 / 1.7.0）和 `thinking-orbs@0.3.1` 打了补丁；
补丁没应用，SDK 的类型导出就少了一截。

修法：worktree 里补跑一次 `npx patch-package`。

教训：`--ignore-scripts` 省下的十几秒，会换来一份**看起来像 SDK 坏了**的类型错误。
判断依据是错误集中在 SDK 的导出成员上，而 `package-lock.json` 没动过——
先确认 postinstall 跑没跑，再怀疑版本。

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
