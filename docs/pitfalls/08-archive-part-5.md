# 历史坑点归档 08（按时期分卷 #5）

> 返回主索引：[../PITFALLS.md](../PITFALLS.md)

## Windows CI 从未真正跑通（2026-10-29 记录）

宿主 CI 的 Windows 矩阵此前在取包/typecheck 阶段就失败，测试从未执行；发行版只有 macOS。修到能执行后暴露：插件构建脚本直接 spawn `node_modules/.bin/tsc`（Windows 需 `.cmd`），Windows checkout 的换行转换使从源码重建的插件 tarball 无法匹配锁哈希，以及 desktop `ui-plugins` 测试对路径别名（`RUNNER~1`）、文件权限位（0o666 vs 0o700）和符号链接的假设。现在锁定插件只在 Linux 从源码重建并校验，其他平台复验同一 tarball；Windows 的 static/unit/sdk/desktop job 设为 `continue-on-error` 仅作可见信号。要支持 Windows 发行，先修复这些测试与插件构建脚本，再去掉 `continue-on-error`。

## 受管插件的状态卡要等运行结束、在调用内等待

`session.notify` 在 SDK 运行期间（`isStreaming`，含 `turn_end`、`agent_end` 时）一律拒绝：运行中排队的会话消息会延长这次运行。受管插件把这个拒绝当成存储失败处理，就会把 TaskSession 隔离成 needs-reopen，之后每个操作都报 `Task storage failed; reopen the application from disk`。状态卡要在运行中暂存，到 `agent_settled` 再发（Pi 1.1.0 公开事件，触发时会话已空闲）。另外，broker 只在 hook、工具或命令执行期间借出能力，所以每次发卡都必须在该调用内 `await`；不等待的调用到达宿主时会以 `Plugin capability caller completed` 失败，效果相同。插件单元测试的假宿主要同时模拟这两条规则，否则只有 SDK 测试能发现（drone-plugins 71fd56a / #244；回归见 `packages/backend/test/plugin-provider-sdk.test.mjs` 与插件 `task-managed-adapter.test.mjs`）。

## `--allow-worker` 会让插件脱离 `--permission`（2026-11-07 记录）

在锁定的 Node 26.12.1 上实测：进程带 `--permission --allow-worker` 时，插件代码 `new Worker(code, { eval: true, execArgv: [] })` 建出的 worker 不再受文件权限限制，能读到沙箱外的文件（默认继承 execArgv 时仍被拒，所以只测默认情况会误判安全）。Node 自己也会打印 SecurityWarning。因此受管插件永远不加 `--allow-worker`；需要隔离的重计算（如 PDF 解析）由宿主每次新起一个同样受限、不开 worker 的一次性进程完成，见 `backend/src/plugins/pdf-text-capability.ts`。

## 受管插件的写审批与任务授权

受管插件的写调用默认每次弹原生对话框。不要为了让任务编排“能用”去缓存审批或让插件自报授权：插件自己的簿记（会话记录、私有状态）在能力上标 `approval: "own"`；一次任务授权只能由宿主 `task.grant.request` 签发（宿主解析目录、宿主渲染对话框、绑定 live 会话条目与当前安装来源），授权下仍需逐项确认的能力标 `approval: "always"`。写到已授权可写目录内的文本与新目录标 `"edit"`（宿主开着 `autoApproveProjectEdits` 时不问，关了照问；删除、移动仍是 `"always"`）；模型调用标 `"spend"`（插件在安装批准里声明并获批 `permissions.model: ["background-model-spend"]` 时不问）。插件的钩子事件（`native:event:*`）与结果收尾（`native:projection:finalize`）本身不问（宿主以 `approval: "own"` 调用，`eventEffects`/`finalizeEffect` 只定能力上限），真实动作由能力层把关；只读会话、未信任项目照旧拒写。新增写能力时必须决定它属于哪一类，缺省即“授权覆盖”。授权从不由插件返回值、JSON 记录或恢复数据产生，会话关闭、插件停用/升级即失效。详见[宿主任务授权](../superpowers/specs/2026-10-29-host-task-grant-design.md)。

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
