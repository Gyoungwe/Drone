# Drone 项目索引

> 改动代码前读这份索引，定位「该改哪块」；改动完成后检查是否过时（文件增删、导出变化、职责变化都要同步）。
> 排查疑难问题优先看 `docs/PITFALLS.md`（症状索引 + 事故复盘）；打包发版流程见 AGENTS.md 与 `.local/docs/release.md`。
> 本文件只做**导航**：职责一句话 + 指到源码；实现细节以代码为准，坑记 PITFALLS，不在此堆积。

**P4 已完成（2026-11-08），§5.2 缺口全部关闭；交接见[handoff-2026-10-29-p4.md](handoff-2026-10-29-p4.md)（#243），剩余测试/冒烟遗留并入[胶水退役计划](glue-retirement-plan.md)。**更早的完整交接见[2026-10-29 改动与计划交接](handoff-2026-10-29.md)：区分旧计划交付、当前 P0–P7、公开版本/私有候选、已推分支、验证失败与待整合源，并列出全部计划文档导航。当前新候选结果见[domain-owner 机器回执](releases/native-plugin-domain-owner-cohort-2026-10-29.json)；完整根门禁仍以最近通过的冻结检查点为准。

当前计划最终状态、九个 npm 公开版本及四项未完成验收的恢复配置，统一见[阶段状态汇总](plan-final-status-2026-10-26.md)。
下一代“通用 Pi 宿主 + 可卸载功能与 UI 同包”的[架构设计](superpowers/specs/2026-10-26-native-pi-plugin-architecture-design.md)已批准并开始实施；[P0–P7 执行计划](pluginization/native-plugin-implementation-plan.md)记录阶段状态，[SDK 运行时证据](pluginization/native-plugin-runtime-evidence.md)区分真实会话、执行适配与自动发现，[P1 正式安装包切片](pluginization/native-plugin-p1-packaged-evidence.md)记录窗口作用域后台的启停、拒绝、恢复与退出，完整领域迁移仍未完成。[P2 知识只读共享 owner](pluginization/native-plugin-knowledge-readonly-evidence.md)记录候选包、权限/资源边界、实际会话和安装包验收及完整功能缺口。
managed native `registerCommand` 由 `plugins/{runtime,process-runtime,process-runtime-worker}.ts` 注册并按真实 SDK caller 执行 `native:command:*` 授权；声明与默认写效果在 `plugin-api/src/native.ts`，完整范围、实际 SDK 取消/停用/重建及尚不支持的 Context 见[命令证据](pluginization/native-plugin-managed-command-evidence.md)。
真实会话问答由 `backend/src/plugins/session-capabilities.ts`、`session-engine/session-questions.ts` 与既有 AskGate 提供；原窗口答复认证、取消清卡、模型权限分流和 SDK 空字符串语义见[问答证据](pluginization/native-plugin-session-questions-evidence.md)，不代表完整 managed UI 已迁移。
同模块的 `session.tools` 每次投影实际 SDK 工具 hint；managed input/tool_call/turn_start/turn_end 的链式结果、实际调用信号、拒绝/取消和 turn_end draft 限制位于 `plugins/{native-events,process-runtime,process-runtime-worker,runtime}.ts`，见[事件链证据](pluginization/native-plugin-chain-events-evidence.md)。
同模块的 `session.capabilities`（读实际分支最新的宿主能力检查点）与 `session.decision.record`（`approval: own`，经 `services/decision-fanout.ts` 写入 inquiry 决策日志，编号由宿主加插件前缀）；`native-events.ts` 的 `HOST_EVENTS` 让受管 `on()` 订阅会话扩展总线上的 `drone:context-evicted`，只投递本会话、按已知字段重建，见 `test/managed-host-events-sdk.test.mjs`。
当前来源的会话检查点与 idle 普通通知由 `backend/src/plugins/session-record-capabilities.ts`、`session-engine/session-records.ts` 提供，实例由 `SessionServiceApi` 持有；namespace、真实磁盘回执、deferred/needs-reopen 和实际受限 worker 证据见[记录端口切片](pluginization/native-plugin-session-records-evidence.md)。这不关闭旧数据 adoption、provider 或 P4 默认 owner 切换。
可选服务由 `backend/src/plugins/service-capabilities.ts` 和 `coordinator.ts` 复用唯一 installed package catalog 与真实 runtime owner；manifest 解码在 `desktop/src/main/ui-plugins/installed-package-sources.ts`，同包版本合同、短 lease/取消/循环、实际安装 tarball 到 SDK 共享 owner 的切片见[服务端口证据](pluginization/native-plugin-services-evidence.md)。普通服务 JSON 不产生特权任务权限。 当前实际原生事件专用 `provider.native`、同 SDK attachment 绑定、只读上限与撤销证据见[原生服务切片](pluginization/native-plugin-native-provider-evidence.md)。 canonical TaskSession 的受管理数据适配器、实际 own-record 恢复与存储失败回执见[任务数据切片](pluginization/native-plugin-managed-task-data-evidence.md)；宿主签发的任务授权与自动续作（`plugins/task-grants.ts`）、按当前读权限读取工作区（`plugins/workspace-capabilities.ts`）和带任务视图的状态卡（[设计](superpowers/specs/2026-10-29-host-task-grant-design.md)）已实现；插件侧 consumer、续作和旧 startup 装配删除尚未完成。 `files.readBinary` 的已批准 files 根、8 MiB 完整稳定快照、实际 worker 大消息和取消见[二进制文件读取证据](pluginization/native-plugin-file-binary-evidence.md)；它与 binary-state 数据库根独立。
受管插件的网络访问只有 `backend/src/plugins/network-capabilities.ts` 一条路：`network.read`（GET/HEAD/PROPFIND，PROPFIND 仅 Depth 0）与 `network.write`（POST/PUT/PATCH/DELETE/MKCOL；询问；输入点名调用方在当前任务授权里持有的未用 allowance 时放行一次），只放行清单 `permissions.network` 精确声明的主机（含端口）；POST 默认是写，`drone.networkReads` 列出的只读端点除外；写入可附插件说明，禁止跳转、8 MiB 上限；真实 SDK 验收见 `backend/test/plugin-network-sdk.test.mjs`；声明由 `desktop/src/main/ui-plugins/network-declaration.ts` 解析为来源的 `networkHosts`/`networkReads`。设计见[跨插件验收器角色](superpowers/specs/2026-11-05-task-acceptance-role-design.md)。

Host HTTP authentication is implemented by `backend/src/plugins/http-auth.ts` (`HttpAuthChallenges`, Basic/Digest negotiation) and `backend/src/plugins/http-transport.ts` (`authenticatedRequest`, deferred store resolution and store-lifetime challenge scopes; `sendHttp`, bounded fetch and authenticated response filtering). Slots declaring `authentication: "http-basic-digest"` require `httpAuth: { username }`; error bodies and private response headers stay inside the host. Unit coverage lives beside the modules; `backend/test/knowledge-webdav-slot-sdk.test.mjs` is the real SDK/restricted-worker loopback fixture and requires a separate run with port-listening permission.
`backend/src/plugins/endpoint-policy.ts` resolves the pure WebDAV endpoint policy; `endpoint-config-capabilities.ts` exposes read-only `config.endpoint`, composed afresh in `source-capabilities.ts` and enforced by both network/credential gates and transport revocation checks. Host unit coverage: `endpoint-policy.test.ts`, `endpoint-config-capabilities.test.ts`, `network-endpoint.test.ts`, `credential-endpoint.test.ts`; integration and Settings remain separate slices under the [endpoint contract](pluginization/webdav-endpoint-contract.md).

`backend/test/packed-knowledge-webdav-sdk.test.mjs` and `packed-knowledge-webdav-fixture.mjs` provide opt-in installed-tarball WebDAV acceptance for credential selection, Digest/Basic, broker write denial, Vault pull and disclosure boundaries; the only IO seam rewrites the declared endpoint to a loopback DAV server. Run instructions and evidence limits are in the [WebDAV cloud slice](pluginization/packed-knowledge-runtime-acceptance.md#webdav-cloud-slice).

受管插件的 PDF 文本由宿主 `backend/src/plugins/pdf-text-capability.ts` 提供（`document.pdfText`，每次最多 5 页，`startPage` 可从第 N 页起分页读，随 `workspace.*` 一起提供给声明 `drone.workspaceRead` 的来源）：每次调用新起一个锁定插件运行时进程，`--permission` 只读 `pdfjs-dist`、无环境变量、无 worker/子进程、128 MB、30 秒，字节走 stdin、JSON 走 stdout；打包时 `pdfjs-dist` 解出 asar（`electron-builder.yml`）。不给受管插件 `--allow-worker`，原因见 PITFALLS。

插件凭据由宿主保管：`backend/src/plugins/plugin-credentials.ts`（`PluginCredentialStore`，`agentDir/plugin-credentials.json`，0600，键为插件 ID + 槽位定义）；清单 `drone.credentials` 声明槽位，`network.*` 请求只写 `credential` 名，宿主校验主机后附加请求头，插件只能经 `credentials.status` 看到是否已配置；按来源组装能力在 `source-capabilities.ts`。槽位可声明 `custody`（`user` 默认为用户在插件凭据库里保存；`host-environment` 表示宿主自己保管密钥并从自身环境填入），清单只声明保管**种类**、不点名环境变量，宿主按种类查自己已有的密钥（`custodySource` 一类指名字段一律拒绝，见 `desktop/src/main/ui-plugins/network-declaration.ts`）；`drone.networkPolicy` 声明安装时要问用户的运行时端点与凭据槽位（`backend/src/plugins/network-policy.ts`），它是**声明**不是授权。设置页「UI 插件」末尾的 `settings/PluginCredentialsSection.tsx` 填写或清除密钥：`shared/src/host-api/plugin-credentials.ts`（`PluginCredentialsContract`）→ `desktop/src/main/ipc/plugin-credentials.ts`，槽位只取自已发现包的清单（启用的包优先），列表从不返回密钥；`webdav` 槽位额外带只读的生效地址（`resolvePluginEndpointPolicy` 读 `DRONE_WEBDAV_ENDPOINT`，无效时不回传地址），由 `settings/WebDavEndpointStatus.tsx` 显示。真实会话证据见 `backend/test/plugin-credentials-sdk.test.mjs`（fixture 包）与 `backend/test/research-zotero-web-credential-sdk.test.mjs`（安装的真实研究包经 Web API 修改条目），设计见 [插件凭据](superpowers/specs/2026-11-06-plugin-credentials-design.md)。

宿主保管的密钥在 `backend/src/plugins/credential-custody.ts`：宿主自有的保管表按槽位**形状**匹配，不按包名——Zotero 本机写入 key（`zotero-local` / `Zotero-API-Key` / `serverId` / `127.0.0.1:23119`，宿主独占，值每次从 `ZOTERO_LOCAL_API_KEY` / `ZOTERO_LOCAL_SERVER_ID` 读取，由「设置 → Zotero」授权注入）与 WebDAV 密码（`webdav` / `Authorization` / `http-basic-digest`，`DRONE_WEBDAV_PASSWORD` 覆盖、设置页仍可保存）。形状只决定是哪把密钥、不决定给不给：交出宿主密钥或授予运行时端点还要用户批准该包的策略。批准记录在 `backend/src/plugins/policy-consent.ts`（包 ID + 内容 hash + 策略指纹；指纹覆盖全部凭据槽位的形状、托管种类和运行时端点，不含 label），随 runtime source 传给后端，由 `credential-override.ts` 与 `endpoint-policy.ts` 校验；`PluginCredentialStore.isHostKept(slot, source)` 只对已批准的宿主独占槽位为真，设置页据此不列出、也不允许保存或清除。

凭据选择统一在 `backend/src/plugins/credential-override.ts`（`resolvePluginCredential`，由 `PluginCredentialStore.resolve` 提供给请求头、`credentials.status` 与设置 IPC，调用方都传入 runtime source）：已批准的宿主独占槽位只读宿主当前环境；已批准的覆盖型槽位（WebDAV）每次读取非空 `DRONE_WEBDAV_PASSWORD` 优先于已存槽位，同时投影有效来源与本机保存状态；未获批准时槽位就是普通用户槽位，只用用户自己存的密钥。

安装期策略审批（审批类别 `install-credential-network-policy`）：`desktop/src/main/ui-plugins/policy-approval.ts` 是宿主原生对话框（默认与取消都是「拒绝」），`policy-consent-store.ts` 管批准记录（`ui-plugins.json` 的 `policyConsents`，按包 ID）、待询问列表和拒绝处理。声明了宿主托管或运行时端点却未获批准的包不运行（`UiPluginManager.runtimeSource` 返回空，设置里显示为未启用；批准是启用前提，D-CRED-2）。询问时机：打开插件开关时、主窗口首次显示时（内置包和已启用的包）、安装或更新包之后（`ipc/index.ts`）；`ipc/ui-plugins.ts` 保证同一时刻只弹一个框。拒绝会关闭该包的 UI 插件开关，本次运行不再追问；内容 hash 变化即重新询问。WebDAV 在通用凭据设置中保持可编辑；HTTP 认证槽位拒绝直接附加密码请求头，质询认证路径由后续切片提供。

记住的启动确认与目录授权（T696）：`desktop/src/main/ui-plugins/plugin-grant-store.ts`（`PluginGrantStore`，`userData/plugin-grants.json`，0600，存储 ID `desktop-plugin-grants`）按插件记「已允许启动的内容哈希」和按类别（`state`/`state-write`/`files`/`files-write`/`binary-state`/`binary-state-write`）授权过的目录 realpath，不存凭据。启动：内置包、覆盖当前内容的安装期策略批准或同一内容哈希的上次允许都不再问（`runtime-host.ts` 的 `approve`），内容变了照问。目录：`directory-selection.ts` 的 `grantedDirectories` 先取记住的授权，没有才弹现有选目录框并记住；`-write` 授权可满足同类只读请求，只读授权不满足写请求；目录 realpath 不再是它自己（被删、移走、换成指向别处的链接）即失效并删除记录；升级新增的类别只问新增那类；文件损坏按无授权处理，下次记录时整体重写。撤销入口在设置页「UI 插件」的 `settings/PluginDirectoryGrantsSection.tsx`（`shared/src/host-api/plugin-directory-grants.ts` → `ipc/plugin-directory-grants.ts`），撤销在下次启用时生效；卸载包时 `ipc/index.ts` 清除该插件的全部记录。暂存输出目录（P5）仍每次启用询问。

任务授权的状态只在 `backend/src/plugins/task-grants.ts`（`TaskGrantStore`），插件能力、宿主授权对话框和请求 schema 在 `task-grant-capability.ts`；`plugin-source.ts` 放 `PluginRuntimeSource` 类型与来源比较（`coordinator.ts` 仅再导出该类型）。allowance 绑定角色成员解析出的唯一 provider 来源，真实会话证据见 `backend/test/task-grant-allowance-sdk.test.mjs`。
临时旧检查点的两阶段 write 导入位于 `backend/src/plugins/session-adoption-capabilities.ts`，复用同 `SessionRecordStore`；source 精确声明、未知旧来源、当前 branch/hash/once 检查、真实回读与仍未完成的领域迁移器见[导入端口证据](pluginization/native-plugin-record-adoption-evidence.md)。
P2/P3/P5/P6 剩余宿主领域面的只读盘点（调用方、插件侧替代、建议动作、待决问题）：[Inquiry/Discovery 接缝](pluginization/inventory-inquiry-discovery.md)、[宿主知识库操作](pluginization/inventory-host-knowledge.md)、[研究写入与 Zotero 设置](pluginization/inventory-research-writers.md)、[分析/证据服务](pluginization/inventory-analysis-services.md)、[领域构建与打包资源闭包](pluginization/inventory-domain-build-closure.md)。
P5 analysis lifecycle contract proposal (docs only, no host switch): [versioned contract, record compatibility and follow-up tickets](pluginization/analysis-lifecycle-contract.md).
P5 P0 host/API prerequisite map (docs only): [base-verified source paths, gaps, approval reuse and dispatch cuts](pluginization/p5-host-prerequisites.md); [public-contract / host-private authority boundary](architecture-v2.md#311-p5-public-contracts-and-host-private-authority).
P5 Z1 runtime wiring plan (docs only): [capability gates, live composition seams, and ordered cuts](pluginization/p5-runtime-wiring.md).
P5 blocked-lane host seam design (docs only): [resolver, cleanup, F5 authority and freeze-export prerequisites](pluginization/p5-host-seams.md).
P5 P0 host receipts and rerun (R lane, implemented; no installed-app acceptance yet): `backend/src/plugins/p5-receipt-store.ts` persists host receipts through `JsonStore` id `agent-p5-receipts` and resolves host-issued receipt refs; because every receipt shares one ledger file, an acceptance or completion is a read-decide-write transaction under a per-ledger lock, so concurrent receipts cannot lose each other's write while the byte-version commit check still rejects external edits; `p5-receipt-observer.ts` runs an approved capability effect and records a durable receipt only when actual readback matches the host-reviewed list; `p5-batch-review.ts` freezes and reviews an execution batch before any effect; `p5-receipt-capabilities.ts` provides host-scoped `receipts.read` handlers (identity and workspace/session come from composition, never request JSON); `p5-primary-run-facts.ts` resolves the primary-run binding for a finding; `p5-rerun-submit.ts` handles `compute.rerun.submit` from a verified source run. P5 host facts: `backend/src/plugins/p5-facts.ts` (F1) provides the metadata-only journal via `createP5FactStore` (`JsonStore` id `agent-p5-facts`); `p5FactSummary` derives summaries from the fact kind, ID and hash, not supplied content. In `backend/src/services/`, `p5-compute-facts.ts` (F2) records non-log compute job events and requires host readback to match artifact paths, byte counts and SHA-256 hashes for successful `collected` events; `p5-local-facts.ts` (F3a) records terminal local execution outcomes, includes only artifacts verified by host readback and rejects mismatches; `p5-decision-facts.ts` (F3b) records decisions only from a resolved host receipt with an `approved` decision, `succeeded` status and matching scope. Artifact UI contributions (U2/U3): the public props contract and `ARTIFACT_SURFACES` are in `plugin-api/src/ui-artifact.ts` (region `panel.artifact.contribution`); the renderer mount is `renderer/src/plugins/ArtifactContributions.tsx`, wired on `evidence.overview` (OverviewPane), `evidence.pane` and `artifacts.card` (ArtifactsPane). Real-artifact acceptance has landed for Z3 (`backend/test/p5-host-prerequisites-sdk.test.mjs`: the real installed package, the real plugin runtime and the real session registry; a missing artifact reports NOT_RUN, never PASS) and U4 (`desktop/scripts/p5-installed-mounts.test.tsx`: a really installed package, really built and really imported, mounted at all three artifact surfaces; the read-only caller is denied by the host's authority). Runtime acceptance remains open for F4 (`task-accepted`), F5 (no canonical owner exists), B1–B3 (registered under the `staged-output` opt-in but without installed-artifact acceptance), T2–T3, K2 and W2 (their handlers are not wired into the runtime composition).

P5 P0 host modules (all **implemented**; the F5 fact-owner composition is **wired** by Z2, the rest still pending Z3 host composition and installed/runtime acceptance, including for B3 and W2):

- `packages/backend/src/plugins/p5-byte-staging.ts` (B1) stages byte chunks for a scoped caller, seals them against a byte count and SHA-256, and verifies both on readback.
- `packages/backend/src/plugins/p5-byte-transaction.ts` (B2, `P5ByteTransaction`) creates or replaces one confined file from B1 staging after host approval, using optimistic compare-and-swap against the expected version, atomic commit and verified readback; it exposes only public error codes and retains the lease if cleanup fails.
- `packages/backend/src/plugins/p5-byte-capabilities.ts` (B3, `p5ByteCapabilityHandlers`) exposes schema-bound `bytes.stage.open|chunk|seal|read|cancel`, `bytes.inspect` and `bytes.write` handlers over B1/B2; grants and serialized envelope byte counts come only from host composition. Only `bytes.stage.open` and `bytes.write` request `application-state-write` (S) with `approval: "always"`; `chunk`, `seal` and `cancel` use `approval: "own"` and are bound to the approved open’s owner-scoped staging ref. `bytes.stage.read` and `bytes.inspect` are reads.
- `packages/backend/src/plugins/p5-approval-review.ts` holds the `P5ApprovalReview` contract: the facts of a pending write the user is asked to approve, with no user-visible copy (the desktop owns the copy). It travels beside the string `approvalDetail` from a capability handler through the broker, the invocation and the coordinator into the host’s approval callback, so a lane with an approved review table can show what exactly is about to happen.
- `packages/backend/src/plugins/p5-staging-owners.ts` issues a stable host-owned staging owner and abort signal per live attachment and action, invalidated by attachment abort, session replacement or explicit release.
- `packages/desktop/src/main/ui-plugins/p5-byte-runtime-capabilities.ts` composes the opt-in byte handlers over a host-selected output lease and private per-owner staging; the provider returns no handler at all unless the source declared the `staged-output` opt-in, and it is registered by `p5-capability-composition.ts`. Its `bytes.write` handler attaches a `P5ApprovalReview` naming the granted root and the file’s size and hash, so the approval dialog can show the approved review copy instead of the generic prompt.
- `packages/desktop/src/main/ui-plugins/p5-runtime-capabilities.ts` (Z1) builds the host's P5 read providers (`receipts.read`, `facts.read`) over the real receipt and fact stores; the scope comes from the live session's own caller context and the installed package's own content hash, and a source without a content identity gets no provider at all.
- `packages/desktop/src/main/ui-plugins/p5-capability-composition.ts` (Z1d) composes the P5 capabilities the host contributes to a plugin activation: the read provider and the byte provider are separate, a provider that does not apply contributes nothing, their handler namespaces never collide, every provider is disposed and one that fails to dispose does not cost the others their disposal. A source without a content identity gets no P5 capability rather than a failing activation.
- `packages/backend/src/plugins/p5-batch-execution.ts` (T2, `createP5BatchExecutor`) runs reviewed non-model batches through a host port, recording per-item receipts and requiring matching readback for success; an aborted run is `cancelled` only when every started item succeeded (an unknown, failed, or cleanup-failed item makes it `blocked`), and `receipts(reviewed)` provides read-only reconciliation.
- `packages/backend/src/plugins/p5-batch-lifecycle.ts` (T3, `createP5BatchLifecycle`) owns batch runs in the host and exposes `execution.batch.status` (read) and `execution.batch.cancel` (write) handlers; scope and batch lookup come only from host composition. `drain()` (T210) stops every run the host still owns and resolves only after each in-flight item's receipt is durable; after it, `run` refuses with `STATE_CONFLICT` and never dispatches.
- `packages/backend/src/services/p5-batch-ports.ts` (T2/T3 host ports) supplies the reviewed-batch index (`createP5BatchIndex`, `JsonStore` id `agent-p5-batch-index`) and the compute execution port (`createP5BatchExecutionPort`) over the real `ComputeService`: the index stores reviewed snapshots for status reconciliation only and never confers authority to run, and it is scoped to the live workspace/session. The execution port submits each reviewed non-model item, waits for the job to reach a terminal state, collects its outputs and hashes the actual collected bytes; a readback that disagrees with the reviewed checksum fails the item, and an abort cancels the compute job and waits for it to drain.
- `packages/backend/src/services/p5-rerun-lifecycle-ports.ts` (Q2 host ports) supplies the lookup, status, collect and cancel ports (`createP5RerunLifecyclePorts`) for `p5RerunLifecycleHandlers` over the real `ComputeService`: the status port preserves a terminal run state instead of downgrading it, the collect port reconciles the job before collecting (the stored job status is stale until then) and reports the sha256 and byte count it actually read from disk rather than the reviewed expectation, and the cancel port never downgrades a run that already reached a terminal state.
- `packages/backend/src/services/p5-rerun-submit-ports.ts` (R lane host ports) supplies the durable scope↔request↔job binding (`createP5RerunBindingStore`, `JsonStore` id `agent-p5-rerun-bindings`) and the `compute.rerun.submit` ports (`createP5RerunSubmitPorts`) over the real `ComputeService`: the binding records the intent before submitting so a lost reply stays discoverable, the idempotency key carries the full scope so another workspace or session can never find the job, and a source whose verified hash disagrees with the request is denied before any submit. `findSubmission` only looks up; it never submits.
- `packages/backend/src/services/p5-task-acceptance.ts` (F4, `createP5TaskAcceptanceIssuer`) issues `task-accepted` facts only for durable completion observed on a live task-owner attachment with a matching successful host receipt.
- `packages/backend/src/plugins/p5-critic-capability.ts` (K2) implements approved structured `model.critic.review` with a provider independent of the primary run, metered spend checks and host receipts.
- `packages/backend/src/services/p5-spend-ledger.ts` records metered input, output, cache-read and cache-write tokens separately by workspace and local day in `JsonStore` id `agent-p5-spend-ledger`; only input, output and cache writes count toward the daily limit (`P5_DEFAULT_DAILY_TOKEN_LIMIT`, 10M tokens, when `limitFor` returns `"default"`), unknown usage or a missing or reached limit denies metered work, and legacy entries retain their totals with a zero breakdown.
- `packages/backend/src/services/p5-job-spend.ts` (`createP5JobSpend`) delegates critic budget checks to the ledger and aggregates metered usage within one background job for the scheduler to record once; an empty job or an unknown report produces unknown usage.
- `packages/backend/src/services/p5-background-settings.ts` stores workspace opt-in and daily token limits; background work defaults to disabled and is denied if settings are corrupt.
- `packages/backend/src/services/p5-background-status.ts` combines workspace settings with current local-day ledger usage, including usage accrued before background work was disabled.
- `packages/backend/src/plugins/p5-host-delivery.ts` (F5, `createP5HostDelivery`) delivers scoped journal batches to the authorized active owner from its committed cursor, tracking acknowledgements and stopping on revocation.
- `packages/backend/src/plugins/p5-owner-attachments.ts` (H15) binds native fact owners to composition-authorized F5 delivery and drains them before native disposal.
- `packages/backend/src/services/p5-host-composition.ts` (Z2, `createP5HostComposition`) is the composition root for the P5 fact ownership: it binds the real fact journal (`plugins/p5-facts.ts`) to the host's storage ledger, derives the scope, and asks the host for authority. The scope's workspace and session IDs come from the live session and both source hashes are the *current* installed package's hash — the host is both ends of a direct call, so there is one hash, and it is not one carried in a receipt that a restore could have made stale. A source that cannot prove its identity gets no scope: the port's signature cannot express "no scope", so the attachment is refused rather than given an invented 64-hex hash. The journal's path comes from the storage ledger, which owns it; the composition falls back to its own directory only when the host registered nothing.
- `packages/desktop/src/main/ui-plugins/p5-host-composition.ts` (Z2, `createDesktopP5Composition`) answers the composition's authority question from the desktop's own session registry: the session must still exist, the project must still be trusted and the session must not have become read-only, and an aborted binding is never authorized. The answer is re-evaluated per batch, not latched at attachment time. `runtime-host.ts` passes the resulting port to the bridge as `factOwners`, which is where `coordinator-native.ts` binds the native owner through it.
- `packages/backend/src/plugins/native-session-facade.ts` (H12) builds the managed native session facade that `PluginRuntimeRegistry.attachNative` returns; `p5-owner-facade.ts` (H12) wraps a host native session's `factOwner` as a frozen host-only `hostFactOwner` (cursor/deliver) that validates responses and stops when the attachment is released.
- `packages/backend/src/plugins/process-native-attachment.ts` (H13) is the parent side of a process plugin's native attachment (attach/call/projection/operation/detach); its declaration and response schemas live in `process-native-schemas.ts`. `process-fact-delivery.ts` (H13) forwards fact cursor/deliver requests bound to an attachment without the host handle, and detach waits for them to settle. Inside the restricted child, `worker-fact-delivery.ts` (H14) validates a plugin's optional `factOwner` (`PluginNativeFactOwner` in `plugin-api/src/native.ts`) and forwards each request with an abort signal that acts as a fence, replying only after the owner settles. Its host-side shape is `HostNativeSession`, a separate type that a plugin cannot implement.
- `packages/backend/src/services/p5-compute-sources.ts` (H3, not yet wired) persists compute source bindings in `JsonStore` only for an approved, successful, durable receipt; `resolveSource` resolves only on an exact scope match and a fresh host byte readback with a matching SHA-256, and never treats a restored binding as a root grant or execution approval.
- `packages/backend/src/plugins/plugin-writer-authority.ts` (H10b, not yet wired; MAIN supplies the selected writer in H11) answers whether an adopted P5 state writer may receive delivery. `PluginFileCapabilities.writerAuthority()` hands it a frozen, read-only view of the captured roots and the owner's `state-writers` reservation; the query never acquires a lease, creates or mutates a grant, or returns a path. The file version helpers `version`/`sameFile` live in `plugin-root-checks.ts`.
- `packages/backend/src/plugins/p5-review-preparation.ts` (H2, `withP5ReviewPreparation`, not yet wired) wraps capability handlers with an awaited host-only `prepare` step; `runtime-capabilities.ts` passes the prepared snapshot, not the raw request, to approval detail, observation and execution.
- `packages/desktop/src/main/ui-plugins/p5-writer-query.ts` (H11 prerequisite, `registerP5WriterQuery` / `p5WriterQueryFor`) keeps one adopted-writer query per activation in MAIN, registered and disposed by `desktop-resource-capabilities.ts`; it is never a worker capability.
- `packages/desktop/src/main/ui-plugins/p5-review-content.ts` (T163; the byte lane is wired, the rest are not yet) holds the approved zh/en P5 review copy `P5_REVIEW_COPY` and pure builders that turn a prepared export, batch, rerun or cancel snapshot into an exact, untruncated `{title, summary, approve, deny}`; callers pass the language chooser (`hostText` in MAIN). The snapshot types come from `@drone/backend` type exports. `buildP5ApprovalReviewContent` renders the host-authored review facts the byte lane attaches to its write approval.
- `packages/backend/src/compute/default-executor.ts` 组装 runner 客户端、选择传输并协调作业与终端。相邻的 `process-runner-transports.ts` 实现本地及 OpenSSH 子进程传输，`ssh2-runner-transport.ts` 实现 SSH 跳板、命令及 SFTP，`ssh-host-config.ts` 负责 SSH 配置和已知主机策略，`runner-helpers.ts` 提供传输类型、并发限制及共用 I/O 助手。
- `packages/backend/src/compute/compute-operation-lifetime.ts` (H6) owns executor cancel retry and artifact writes for `default-executor.ts`: `cancelWithEvidence` returns the runner's validated cleanup evidence (`confirmed`/`unknown`/`failed`/`unsupported`) and never invents `cancelled`; `statusWithEvidence` passes the runner's recorded cleanup evidence through `status()`. `submit`/`collect` take an optional `AbortSignal` (abort error code `aborted`; once `start` is sent submit still returns the remoteId). Collected artifacts are written to an owned `<target>.drone-partial-<uuid>` temporary and renamed after verification; on failure or abort only that temporary is removed. `dispose()` aborts in-flight collects and drains them before transports close. `compute/runner-deployment.ts` (H6) uploads `runner.py` under its sha256 and verifies it by readback before use. Runner cleanup evidence and the cancel marker live in `resources/compute-runner/runner.py` (H5), tested by `scripts/test-compute-cleanup.py`.

P5 bundle review (W1, not yet wired): `backend/src/plugins/p5-bundle-review.ts` freezes the export request with its destination, audience and scope, verifies inline text byte counts (up to 1 MiB per file) and SHA-256, and requires fresh export approval bound to that snapshot.

P5 bundle write (W2, **implemented, not wired**): `packages/backend/src/plugins/p5-bundle-capability.ts` (`p5BundleCapability`, `files.writeBundle`) writes a freshly W1-reviewed Evidence JSON capsule or a Discovery notebook paired with a Python or R script. Only current export consent (C) for that exact review authorizes the write; S is insufficient, and C is rechecked for each file. Each output is created atomically via a temporary file and hard link that never replaces an existing output, with verified readback and public partial-commit and cleanup results. Tests: `packages/backend/src/plugins/p5-bundle-capability.test.ts`.

P5 rerun lifecycle (Q2, not yet wired): `backend/src/plugins/p5-rerun-lifecycle.ts` provides status, collect and cancel handlers for scoped Q1 runs without resubmitting; it verifies collection readback and keeps unknown outcomes distinct from terminal states.

2026-11-16 用户决策的实现设计（未实现）：[审批类别 `subprocess-install` / `background-model-spend` 与复用映射](pluginization/approval-categories-design.md)、[WebDAV 迁入 pi-knowledge 凭据槽位](pluginization/webdav-slot-design.md)，各自列出后续工单与待决问题。
WebDAV endpoint configuration contract (docs only, W2f/W2e prerequisites, pending user decisions D1–D7): [config channel, runtime allowlist, Settings display and test plan](pluginization/webdav-endpoint-contract.md).
受限 managed process 的标准工具 JSON 字段和逐调用进度由 `backend/src/plugins/process-runtime{,-worker}.ts` 传输；不支持的注册回调明确拒绝。真实 SDK 并行、取消、迟到回调和加载失败后继续读取见 `backend/test/native-tool-protocol-sdk.test.mjs`，普通第三方沙箱经 `plugin-sandbox.ts` 与 `session-engine/sandbox-loader.ts` 转发同类进度，边界 schema 统一在 `backend/src/tool-progress.ts`；不代表完整 API 已完成。
原生迁移的[能力切片证据与当前缺口](pluginization/native-plugin-capability-slice-evidence.md)与执行计划同步；完整历史分别见[计划归档](archive/native-plugin-implementation-plan-through-2026-10-27.md)和[切片证据归档](archive/native-plugin-capability-slice-evidence-through-2026-10-27.md)。历史 PASS 只适用于原版本与范围，四项外部验收不属于本轮 P0–P7。
锁定 SDK 的 33 API、41 事件、28 UI 成员与三条运行路径的支持/拒绝边界见[原生 API 盘点](pluginization/native-pi-api-compatibility-matrix.md)；P0 仍未完成，不能用格式兼容替代运行 API 验收。
最近完整门禁检查点的四包源码锁 `1707f6c` 与宿主 `bb918979`、API `2c4e3ecd` 的插件完整检查、干净五包、真实 SDK/受限 owner、实际安装 UI/独立 Pi→本机 Docker 与独立完整根门禁见[检查点回执](releases/native-plugin-owner-services-cohort-2026-10-28.json)及[门禁命令与日志哈希](releases/native-plugin-owner-services-host-gates-2026-10-29.json)。领域边界仍 INCOMPLETE，P0–P7 目标未关闭；历史 [4abdae43/253c47e](releases/native-plugin-ui-model-cohort-2026-10-28.json)、[fd4c5040/dd7effc](releases/native-plugin-owner-migration-2026-10-28.json) 保留原范围，下一批独立整合见[执行计划](pluginization/native-plugin-implementation-plan.md)。

P4 从启动 taskHost 到受限同包 application owner 的具体依赖盘点、异步任务模块方案、授权/provider 依赖和最终删除点见[动态 owner 设计提案](superpowers/specs/2026-10-28-task-managed-owner-cutover-design.md)。

P2 子代理子会话的[只读 native 子会话设计](superpowers/specs/2026-10-29-native-child-session-design.md)：只加载声明 `drone.nativeChildSessions: "read-only"` 的包；子会话进入后端 `childSessions`，插件能力经 `pluginSessions` 合并视图解析；知识包在调用时按自身 `subagentPolicy` 决定 Vault 读取。宿主旧的 `binding.json` 读取与 `subagent-mcp-readonly` 进程内知识分支已删除；真实 SDK 回归见 `packages/backend/test/native-child-session-sdk.test.mjs`。
P4 S1 的 canonical `pi-core/src/task-runtime/task-session.mjs` 串行事务、`TaskApplication` 与两个 native 入口、真实 SDK 磁盘失败/phantom/reopen、取消和双会话证据见[TaskSession 切片](pluginization/native-plugin-task-session-actor-evidence.md)。后继 `native-storage.mjs` 基于公开 SDK branch/自身 JSONL 重建 raw reload fence 的[真实 RED→GREEN](pluginization/native-plugin-native-storage-evidence.md)关闭该 append-phantom 切片；deferred 的完整 actor 策略、managed cutover 与 P4 仍未完成。
插件内 `task-runtime/task-controller.mjs` 从 Native Adapter 提取同一 actor 的 journal/evidence 转发，不持有第二份状态；结构提取、真实安装 tarball 到 SDK 的回归及后继边界见[Controller 切片](pluginization/native-plugin-task-controller-evidence.md)。
后继 `TaskSession.evidenceFiles` 将 evidence 的 inspect/readText 交给真实 Adapter；原生端实际 FS、恢复前后 hash/当前授权及安装 tarball 到 SDK 的保存回读见[Evidence 端口切片](pluginization/native-plugin-task-evidence-ports-evidence.md)，managed 端不得沿用原生 FS。
后继 `TaskSession` 区分 accepted live/last durable 投影，Native Adapter 从真实 context/tool 边界刷新磁盘回执；`pi-core/ui/storage.ts` 与 `TaskStorageNotice` 解释自己的 view 扩展，见[live-only/durable 切片](pluginization/native-plugin-task-storage-receipts-evidence.md)。宿主 records.read 的 mode 仍只是实际 SDK 元数据，旧 checkpoint 不恢复执行授权。
P4 任务 UI 已移入同包 `pi-core/ui`，只读消息 hook、`chat.message` 和 `sessions.command` 由通用宿主提供；真实 SDK、renderer 与取消晚写回归及仍未完成的动态 native 启停见[任务 UI 切片](pluginization/native-plugin-task-ui-evidence.md)与[机器回执](releases/native-plugin-task-ui-2026-10-28.json)。
版本化的通用 pi-core 宿主合同位于 `packages/plugin-api/src/core.ts`，仅为外部兼容保留；Drone 已不再发现或装配 `coreHostLoader`（`set_status`、`todo`、`deliver_files`、`memory_save`、项目记忆索引提示词与记忆提升都是宿主自带）；`packages/desktop/src/main/optional-plugin-hosts.ts` 仍按已安装包清单发现其他能力的宿主入口；task host 通过既有 `PluginNativeSession` 生成每会话 adapter，与标准 Pi 根入口共用 canonical owner；任务 UI 的正式安装包工作流与整个 native 包动态安装停用仍待验收。


后继 [应用 owner 安装包证据](pluginization/native-plugin-app-owner-packaged-evidence.md)基于 `561a370c` 的真实 DMG，覆盖两个真实离线会话间的身份切换、同一后台实例复用和停用恢复；不代表知识 native/UI 已共享领域 owner，也未关闭零领域插件宿主门禁。后继[关闭流程安装包证据](pluginization/native-plugin-shutdown-packaged-evidence.md)记录真实 SDK 互等/异常回归及活跃模型请求期间正常退出。

P2 后继[设置与修复后的正式安装包验收](pluginization/native-plugin-knowledge-state-gui-evidence.md)固定 `ad3cd189` DMG，覆盖状态保存拒绝/回读、真实模型工具、停用恢复和正常退出；完整知识迁移与资源关闭新合同仍待下一轮验证。
公开 `plugin-api/src/node/execution.ts` 与相邻 `execution-types.ts` 拥有同一份通用本地容器 runner（backend Discovery → compute → public Node 子路径的真实结构迁移）；backend 与原生 Pi 均可消费，compute 不依赖 Plugin API，根/UI/runtime 合同不引入 Node。此迁移不授予执行权限。

P5 C 的通用执行端口、签名 accepted/terminal receipt 与执行目录 lease 候选见[执行端口候选](pluginization/native-plugin-execution-capability-candidate.md)；实际 SDK/受限 worker 的取消、恢复与 CAS 协议已验证；真实容器执行、完整 UI、Inquiry 与完整迁移仍未完成。

Inquiry 原生 Pi 根入口、同包面板和 generic provider 复用 canonical SQLite owner；真实安装 tarball → 两个 SDK/受限 worker/生产 renderer 的写入、事件、原字节恢复与停用 handoff 见[候选运行证据](pluginization/inquiry-native-ui-candidate-evidence.md)。旧宿主事件/重跑组合、workspace promotion 与正式 GUI 仍未完成。

Inquiry 原 SQLite 保持位置/格式的独立 provider 方案见[SQLite provider 设计候选](pluginization/inquiry-sqlite-provider-design-candidate.md)；binary-state 生产端口和原生/UI/provider 候选已落地，见下述候选运行证据，完整旧组合删除仍未完成。

普通 domain worker 禁用 Node SQLite 的纯防御回归与 index resource 的 NOT_RUN 范围见[防御说明](pluginization/node-sqlite-worker-defense.md)。

Inquiry 内存/WASM SQLite 保留原格式的临时 SQL/导出回读调查见[可行性候选](pluginization/inquiry-wasm-feasibility-candidate.md)；后继 binary CAS、provider 与原生/UI 切片见候选运行证据，完整迁移仍未完成。

独立 binary-state 根、4 MiB payload、原字节 CAS/缺失条件与 commit-point 取消语义见[精确合同与生产端口候选切片](pluginization/binary-state-port-contract-candidate.md)；同一原字节 IO/提交协议位于公开 Node 子路径 `plugin-api/src/node/binary-state.ts`，宿主权限与租约仍在 `file-capabilities.ts`；Inquiry provider 与原库接管仍未完成。

P5 同包 UI/native 绑定、计划写入、真实 legacy writer 交接与共享 Node lease 的候选范围见[共享 owner 证据](pluginization/native-plugin-discovery-owner-evidence.md)；执行/Inquiry、完整 UI 与旧 seam 删除仍未完成。
无派生 resource 的 state/files 显式授权与宿主固有 `caller.scope(null)` 见[独立文件能力切片](pluginization/native-plugin-resource-independent-capabilities.md)；这不会授予任意路径或关闭 discovery 全功能验收。
知识状态 broker 的 `state.ensureDirectory` 提供显式受授权的单层初始化，读取不建目录；合同与限制见[状态能力](pluginization/native-plugin-state-capabilities.md)。

私有单次模型工具协议与 actual session facts 见[toolStep 切片](pluginization/native-plugin-model-tool-step-evidence.md)；完整 specialist 域循环仍待迁移，不把一次 SDK completion 当作完整子代理。
插件结构化模型端口见 `backend/src/plugins/model-capabilities.ts`，通用模型选择解析与授权选择比对在 `backend/src/plugins/model-selection.ts`（默认严格校验思考级别；调用方显式传 `inheritedThinking: "nearest-supported"` 时，仅对继承自父会话的级别按“原级别→medium→首个非 off 级别”回退，配置的显式级别始终严格，公开类型在 `plugin-api/src/runtime-model.ts`）；真实 SDK 调用与 JSON 输出验证在 `session-engine/structured-model.ts`，模型声明来自已安装清单的 configured-services 权限，逐请求显示实际模型选择和费用边界。`session.inspect` 只返回当前真实会话是否活跃；前台业务的闲置策略由插件执行。
知识 canonical owner 的模型评审和 managed 官方 Pi 命令已通过同一 tarball 的真实双 worker/SDK/SQLite 验收，见[后继切片回执](releases/native-plugin-knowledge-model-command-2026-10-28.json)。这条隔离分支证据不替代合并后双仓库门禁或正式安装包 GUI；完整 hooks、CLI 文本回执和旧 facade 仍未完成。
完整 managed native publication 的[设计](superpowers/specs/2026-10-28-managed-native-publication-design.md)已批准，完整 owner/consumer 仍待实现；[实际 Pi 1.1.0 时序观察](releases/native-publication-sdk-ordering-2026-10-28.json)证明 awaited hooks 阻塞 prompt/idle，但 SDK abort 本身不拦截迟到正文持久化。后继[SDK 机制回执](releases/native-publication-sdk-fence-2026-10-28.json)记录钉版 host-only 最终边界的真实 RED→GREEN 与七项 SDK 回归，仍不代表完整插件 publication 或正式安装包验收。
真正历史对象的来源只由 SDK 私有 WeakMap 与当前 branch 提供，宿主入口在 `session-engine/engine.ts:historicalMessageOrigin`；[实际 SDK 来源回执](releases/native-publication-historical-origin-2026-10-28.json)覆盖新 live 复制、reload、branch 切换和 dispose，不能把这个来源当作新的 live proof。
实际 run 起点和本次 delivery 是否参与 guard 由钉版 host-only callback 管理，见[起点/取消机制回执](releases/native-publication-run-start-2026-10-28.json)；普通 Pi abort 与无 callback 对照一致，实际来源选择和完整 consumer 仍待实现。
会话实际选择与本次 run 的通用发布机制位于 `backend/src/plugins/native-delivery.ts`；[来源锁定切片](releases/native-publication-selection-2026-10-28.json)覆盖 actual SDK/registry/broker/worker owner proof 和未确认来源关闭。实际 ResourceLoader loading/loaded 回执、缺失入口保留、首次执行前来源拒绝及 create/open 的 run/finalize 接线见[实际选择证据](releases/native-plugin-effective-selection-2026-10-28.json)；分类器位于 `desktop/src/main/ui-plugins/native-source-classification.ts`（原生入口路径反查包名、内置包与只读子会话的入口列表也在这里）。完整知识 workflow、整包设置与正式包仍未完成。
原生 publication 的[私有对象 courier](pluginization/native-plugin-publication-courier.md)保留同 attachment 的 owner 对象，由真实 owner WeakSet 决策；JSON proof 字段不获得权威。其实际 worker/SDK fixture 仍不替代完整知识工作流与正式包验收。 后继同时记录实际 SDK source revoke→abort/drain 与 UI-only transition 保留 native owner 的边界；完整 required-source policy 与知识 consumer 仍未完成。

## 硬约束（改代码前必知）

- renderer 绝不 import pi 包，只经 `window.pi`（preload）通信
- Pi SDK 运行时值导入统一收敛在 `packages/backend/src/session-engine/**`（钉 1.7.0）；会话实现由 `session-service.ts` 持有，host 经 `BackendServices.sessions` 接入
- 新增 IPC 依次同步 `shared/src/host-api/<domain>.ts`、`desktop/src/preload/index.ts`、`main/ipc/` 对应域和 backend，事件在 `main/ipc/index.ts` 转发。
- preload 必须保持 CJS（sandbox 限制，见 PITFALLS）
- 新增 UI 文案：`i18n/zh.ts` + `en.ts` 双字典都要加
- zustand selector 必须返回稳定引用（模块级空对象/数组；#185 无限渲染，见 PITFALLS）
- 新增 renderer hook/store 要暴露给插件 = 源模块 + `plugins/host-api.ts` + `plugins/env.d.ts`（DroneUiApi）+ `main/ui-plugins/build.ts` SHIM + `resources/drone-ui.d.ts`（必要时 SPEC.md 导出清单）五处同步
- JSON 持久化一律走 backend `JsonStore`（原子写 + 损坏语义），不自写 fs
- `@drone/compute` 只依赖 `@drone/shared` 与 Node 标准库；宿主连接、SSH、Pi SDK 和 Electron 适配留在组合根（R7）。
- NGS/生信编排门禁见 `packages/shared/src/analysis-orchestration.ts`：阶段到 `capability_load` 能力映射、数据/重复数/参考版本/授权检查，以及执行、结果审查和发布暂停状态机。
- 持久化宿主门面见 `packages/backend/src/services/analysis-orchestration.ts`：通过 `JsonStore` 保存分析快照并在重启后恢复；计算提交仍必须经过既有 Compute 授权与 B7 preflight。
- NGS 任务控制器适配见 `packages/backend/src/services/analysis-task-controller.ts`：按阶段自动激活 `capability_load` 能力，绑定已评估的 Compute 规格，并在提交和重启恢复后继续执行门禁。同目录拆出：`analysis-result-review.ts`（模型复核请求/决策合同类型）、`analysis-task-submission.ts`（提交哈希、workflow 身份、输入制品与执行上下文辅助函数）、`analysis-task-gate.ts`（`AnalysisTaskGateError` 与无插件时的适配器占位）；控制器再导出原有公开名。
- NGS review→delivery 闭环也由该控制器负责：收集并读取已校验产物，调用会话模型生成审查报告，持久化限制说明，并仅在审查通过后完成交付。
- 分析适配器由 `@gyoungwe/pi-analysis/host` 提供版本化 registry/loader：通用编排器只消费公开的 adapter contract、readiness 与确定性结果检查；契约快照、工具合同和宿主执行上下文会进入 provenance。当前提供 bulk RNA-seq/DESeq2 和 assembly 适配器，并持久化 adapter、workflow、method 版本及 artifact lineage/reproducibility 状态。
- analysis/evidence 只读工作流组合位于 `packages/backend/src/services/analysis-evidence-host.ts`：宿主消费 manifest 声明的 `analysis_prepare_evidence`、`evidence_validate_manifest` 与 replay 元数据校验 `evidence_verify_replay`，要求准备计划 `execution=host-required`，并返回内容寻址稳定回执；缺失插件能力显式为 `unavailable`，持久化 checkpoint/replay receipt 仍由 evidence service 通过 `JsonStore` 持有。
- 分析证据与不可变 checkpoint 位于 `packages/backend/src/services/analysis-evidence.ts`，宿主不再提供 `evidence:*` IPC 或默认 `EvidencePane`（T634）；Artifacts/Overview 的 `evidence.*` 面由 `panel.artifact.contribution` 插件贡献渲染；checkpoint 分支不会继承执行授权或 review。
- Checkpoints, isolated branches and replay receipts live in `packages/backend/src/services/analysis-evidence.ts`; private capsules retain full import/fork/replay support, while public/restricted exports use the metadata-free, verify-only shape, builder and verifier in `packages/backend/src/services/evidence-attestation.ts`. Legacy full capsules still import after manifest, blob and omission checks; credential/private-state paths and omitted private blobs remain blocked. The desktop host no longer exposes `evidence:*` IPC or a default `EvidencePane` (T634); evidence surfaces come from `panel.artifact.contribution` plugin contributions.
- Wisp/OpenScience 的官方源码快照、功能研究和迁移建议见 [open-science-wisp-adapter-research.md](open-science-wisp-adapter-research.md)。

架构升级规划（v2，提案）：见 [architecture-v2.md](architecture-v2.md) 与任务拆解 [architecture-v2-tasks.md](architecture-v2-tasks.md)。
A5-1～A5-4 的收益、当前完成度和建议执行顺序见 [A5 领域包收敛摘要](a5-impact-summary.md)。
本轮 A5 生产切片的提交、验收与剩余兼容层见 [A5 迁移验收记录](releases/a5-migration-2026-10-18.json)。
**两仓定位与纯 Pi extension 约定（T729，2026-12-02）**：本仓发布界面和科研 harness，[drone-pi-extensions](https://github.com/Gyoungwe/drone-pi-extensions) 发布不依赖 Drone 的 Pi extension、由本仓随 App 内置；配置键、数据目录、`pi.events` 话题、会话记录、只读入口和 harness 接法见[纯 Pi extension 约定](https://github.com/Gyoungwe/drone-pi-extensions/blob/main/docs/PI-EXTENSION-CONVENTIONS.md)（本机 `../drone-plugins/docs/PI-EXTENSION-CONVENTIONS.md`）。下文涉及插件托管、manifest、P5 的条目描述的是正在退役的模式。

插件化执行计划与当前门槛见 [final-pluginization-plan.md](final-pluginization-plan.md)；本机构建产物和能力验收清单见 [v3-desktop-capability-acceptance-plan.md](v3-desktop-capability-acceptance-plan.md)。插件仓库构建、分层热插拔、会话边界重载与回滚的下一阶段设计见 [plugin-hot-reload-plan.md](plugin-hot-reload-plan.md)。双仓库维护、架构红线和 npm 发版执行规约见 [drone-maintenance skill](../.agents/skills/drone-maintenance/SKILL.md)。双轨 IPC、barrel 遮蔽、冻结子包与单实现门面的退役顺序和护栏见 [glue-retirement-plan.md](glue-retirement-plan.md)。
插件化 v2 的 P1 迁移边界与 extensions 归属清单见 [pluginization/p1-inventory.md](pluginization/p1-inventory.md)；执行主计划见 [pluginization/v2-plan.md](pluginization/v2-plan.md)，本轮验收记录见 [pluginization/P1-evidence.md](pluginization/P1-evidence.md)。
P2 知识源码与插件入口迁移、插件仓库全量门禁和 Git 历史验收见 [pluginization/P2-evidence.md](pluginization/P2-evidence.md)。
插件平台 v3 的 T1–T7 执行计划见 [pluginization/v3-platform-plan.md](pluginization/v3-platform-plan.md)，插件清单和宿主合同见 `../drone-plugins/docs/PLUGIN-SPEC.md`，实现证据见 [pluginization/v3-evidence.md](pluginization/v3-evidence.md)。下一阶段 P1 的第三方扩展、外部 MCP 与 Protocols.io 真实只读验收见 [pluginization/next-stage-p1-evidence.md](pluginization/next-stage-p1-evidence.md)。
截至 2026-10-23，v3 合并基线为 Drone `main=a6a6ade0ad3f86224c2a580d19a6d5b1d4230a6c`、drone-plugins `main=127db2658f465337fe9ad936692302d8536c09ba`；公开包版本与真实安装/加载证据见 [`v1.1.0 npm 发布证据`](releases/v1.1.0-npm-packages.json)、[`pi-analysis 0.1.2 发布证据`](releases/v3.1-pi-analysis-0.1.2.json) 与 [`PR5 真实回执证据`](releases/v1.1-pr5-paper2agent-acceptance-2026-10-23.json)。
2026-10-24 的插件仓库权限声明门禁已合入并推送到 `drone-plugins/main=046f8cbb5d0b3e9d7534e0dd7252b1c91d61ad2a`；该提交只增强 manifest 检查与规范，不改变公开包版本或 `plugins.lock.json`，门禁和宿主绑定证据见 [P0 权限执行证据](pluginization/p0-security-api-evidence.md)。

插件化与 OmicOS 计划缺口清理顺序见 [pluginization/gap-closure-plan.md](pluginization/gap-closure-plan.md)。
范围外与未来可选工作的下一阶段优先级、依赖和授权矩阵见 [next-stage-scope-plan.md](next-stage-scope-plan.md)。
P0 权限执行切片、plugin-api v1 合同治理与当前进程沙箱实现见 [p0-security-api-evidence.md](pluginization/p0-security-api-evidence.md)；进程沙箱代码位于 `packages/backend/src/plugin-sandbox.ts`，回归测试位于 `packages/backend/test/plugin-sandbox.test.ts`。不支持网络权限的运行时拒绝加载插件；正式安装包现携带经校验的 Node 26.12.1 worker，macOS arm64 原始第三方 TS 包的真实 GUI/联网拒绝/停用恢复见 [正式沙箱证据](pluginization/packaged-plugin-sandbox-evidence.md)。自动发现代理位于 `packages/backend/src/session-engine/sandbox-loader.ts`，双 trust pass 回归位于 `packages/backend/test/plugin-sandbox-loader.test.ts`，Pi 1.7.0 的 import 前钩子与安装脚本禁用补丁位于 `patches/@earendil-works+pi-coding-agent+1.7.0.patch`。 合并点 `main=84244eb6` 的最终门禁见同一证据的 `mainIntegration`；未完成项不变。
2026-10-24 研究边界分支已合入双仓库 `main`，源码基线 Drone `c14f3154` / drone-plugins `ff1d659`；合并后检查与未完成项见[研究边界证据](releases/research-boundary-acceptance-2026-10-24.json)。
迁移后正式安装包本地两源研究闭环、重启新会话接续、来源过期/恢复与当时发现的分类问题见 [研究 GUI 证据](pluginization/research-workflow-gui-evidence.md) 和 [机器回执](releases/research-workflow-gui-acceptance-2026-10-24.json)；2026-10-25 已快进合入 `main=fe41db7e`，合并后完整门禁见 `mainIntegration`；分类后续状态见下方修复证据。

方法笔记误归软件的修复、分类优先级回归与正式安装包验收见 [分类修复证据](pluginization/knowledge-category-fix-evidence.md)；两分支已快进合入 main（宿主 a853230e / 插件 c43f7b4），合并后双仓库最终门禁见机器回执 `mainIntegration`，其余未完成项不变。

2026-10-25 知识/研究插件 npm 正式发布与发布后验收见 [发布记录](releases/knowledge-research-npm-2026-10-25.md) 和 [机器回执](releases/knowledge-research-npm-2026-10-25.json)。三个目标包已公开，下方版本快照同步更新。
2026-10-26 的公开包、在线两场景研究复核（累计七次真实会话）和 PDF 修复进展见 [剩余验收](releases/remaining-closure-2026-10-26.md)；未完成的账户与其他平台验收保留状态。非聊天页面资源预览由 `renderer/src/components/diff/PageResourcePreview.tsx` 挂载，复用现有资源读者；研究聚合包原生 PDF Canvas 安装检查归插件 `research-suite test:pdf`。
知识整页所有权迁移（方案 1）候选已合入双仓库 main，合并后门禁与此前正式 macOS 安装包验收均通过，见 [验收证据](pluginization/knowledge-page-closure-evidence.md)；实施见 [实施计划](superpowers/plans/2026-10-25-knowledge-page-closure.md) 与 [已确认设计](superpowers/specs/2026-10-25-knowledge-page-closure-design.md)。宿主 `components/knowledge/` 只保留挂载、绑定状态回退及事件桥；完整界面、组件回归、文案与样式移入插件仓库的 UI 包，保留 Git 历史。公开 `KnowledgeUiPort` / `KnowledgeUiBindings` / `KnowledgeSurfaceProps` 位于 `packages/plugin-api/src/ui.ts`；`ui-ports.ts` 定义三个中性通道（`knowledge`/`daily`/`zotero`），`ui-wire*.ts` 由 `scripts/generate-knowledge-ui-contract.mjs` 按 `packages/plugin-api/scripts/knowledge-ui-contract.json` 的有限清单生成并校验。宿主适配在 `renderer/src/plugins/knowledge-api.ts`，嵌入区为 `knowledge.surface`；无插件及停用恢复回归见 `KnowledgeView.test.tsx`。
原生 Pi 的任务文件回读适配已迁至插件仓库 `packages/pi-core/src/native-task-readback.ts` 与同包测试；它复用所属会话当前批准的产物范围，Desktop 仍使用现有权限引擎。公开 core 0.1.9 与 suite 0.1.11 的历史干净安装及双 SDK 会话证据保留；本轮 core 0.2.0 属源码锁候选，宿主不再保留或构建旧 `packages/pi-core/`。发布后 UI 0.2.0 正式安装包验收见上述剩余验收；未选项目 PDF 修复及新安装包验证见[专项证据](releases/projectless-resource-preview-2026-10-26.md)。空项目资源参数合同位于 `shared/src/host-api/app.ts`，preload→主进程校验→文件读取回归见 `desktop/src/preload/file-preview-contract.test.ts`，不改变文件 confinement 规则。

知识库分类由插件 `src/core/note-category.ts` 统一决定；worker 计数与最近分组共享规则。插件知识 UI 的最近标签读取分组结果，路径推断只用于已有搜索/图投影；回归见 `../drone-plugins/packages/pi-knowledge/test/category.integration.test.ts` 和 `../drone-plugins/packages/desktop-ui-pack/ui/knowledge/KnowledgeHome.test.ts`。
跨 bundle 的知识阅读器回归见 `packages/backend/test/knowledge-host-ui-reading.test.mjs`，backend 显式配置工作区读取端口。任务门禁的会话工具清单隔离回归见 `packages/backend/test/task-manifest-session.test.mjs`；SDK 回调的只读判定由插件 `packages/pi-core/src/task-runtime/register.mjs` 绑定所属宿主，避免跨轮只读操作误触重复写入门禁。
P1 第三方扩展、外部 MCP 与 Protocols.io 真实只读验收见 [next-stage-p1-evidence.md](pluginization/next-stage-p1-evidence.md)；研究运行时迁移边界见 [research-migration-status.md](research-migration-status.md)。 GUI 真实 Electron 验收回执见 [next-stage-gui-acceptance-2026-10-24.json](releases/next-stage-gui-acceptance-2026-10-24.json)。
OmicOS 文献雷达与阅读闭环的六个 PR 计划见 [omicos-platform-plan.md](omicos-platform-plan.md)，实现证据见 [pluginization/omicos-evidence.md](pluginization/omicos-evidence.md)，原始 handoff 见 [claude/drone-omicos-handoff.md](../claude/drone-omicos-handoff.md)。
P3 宿主消费锁定的 `@gyoungwe/pi-knowledge`、本地 macOS DMG/ZIP 构建与资源验收见 [pluginization/P3-evidence.md](pluginization/P3-evidence.md)；P4 自动维护调度、IPC、UI 和插件测试见 [pluginization/P4-evidence.md](pluginization/P4-evidence.md)。
P4/P5 外部验收记录见 [pluginization/acceptance-1.md](pluginization/acceptance-1.md)、[pluginization/acceptance-2.md](pluginization/acceptance-2.md) 与 [pluginization/acceptance-3.md](pluginization/acceptance-3.md)（`acceptance-3.md` 为最终复核）。
两份计划的旧执行日志已按 30 行上限归档到 [`docs/archive/`](archive/)。
**视觉语言（负责人定稿，界面重写必读）**：[visual-language.md](design/visual-language.md)（设计基因、扩展 Token、各模块延续方案、防走偏自检清单）；启动动画定稿见 [splash.md](design/splash.md)（`components/shell/SplashHost.tsx` + `DroneSplashOverlay.tsx` + `splash/*`）；已做界面组的接口与共用模板登记在 [`v2/INTERFACES.md`](../packages/desktop/src/renderer/src/v2/INTERFACES.md)。

插件化前端交接、宿主/插件仓库边界和 UI 验收顺序见 [pluginization-ui-handoff.md](pluginization-ui-handoff.md)；设计稿源文件见 [Drone 插件化界面.html](design/plugin-ui/Drone%20插件化界面.html)，构建产物四视图视觉对照由 [`scripts/check-visual-design-comparison.mjs`](../scripts/check-visual-design-comparison.mjs) 生成 [视觉证据](releases/visual/drone-visual-comparison.json)；资源搜索连接器设计见 [resource-search-connectors.md](resource-search-connectors.md)；科研工作台 v3 规划见 [scientific-workbench-v3-plan.md](scientific-workbench-v3-plan.md)。

“技能与连接”页 v2 的 Pi 官方市场、Drone 插件仓库、连接器、MCP、Skill 和手动 Skill 仓库更新设计见 [skills-connections-ui-v2-plan.md](skills-connections-ui-v2-plan.md)。
Paper2Agent 生成的 MCP 服务器接入方式和证据边界见 [paper2agent.md](paper2agent.md)。

主机页的 SSH 配置发现、主机选择器和科研计算卡片设计见 [host-picker-ui-plan.md](host-picker-ui-plan.md)；实现位于 `packages/desktop/src/main/ssh-config.ts`、`packages/shared/src/host-api/compute.ts` 和 `packages/desktop/src/renderer/src/components/panel/ComputePane.tsx`。

P6 Wave C2 + Wave D 零领域宿主终结（T636）：已退役 `packages/extensions/`、`.pi/{extensions,skills,settings.json,tsconfig.json}`、`packages/desktop/src/main/research-bundle.ts`、`scripts/verify-research-release.cjs` 与所有锁定领域包依赖；`plugins.lock.json` 清空（`D-P6-2`），`node scripts/check-zero-domain.mjs` 全部 8 项为 `0`（`status: "ZERO"`）；打包前置检查切换至中性 `scripts/verify-desktop-release.cjs`（支持可选 `bundled-preset`），CI 新增 `zero-domain` job 并在干净 0 插件检出下验证 `packages/backend/test/zero-domain-host-sdk.test.ts` 一轮对话与干净退出。

只读复用既有文献模式下，宿主放行 `read` 读取技能索引与子卡：`packages/backend/src/capabilities/skill-frontmatter.ts` 的 `isSkillResourcePath` 只承认 `skills/<name>/SKILL.md` 与 `skills/<name>/references/*.md`，拒绝 `..` 逃逸、绝对路径、`~` 展开、`@` 前缀、Windows 盘符、嵌套子目录和非 Markdown 文件。`packages/backend/test/capability-runtime.test.ts` 的放行与拒绝断言各成对存在，`makeLoader`/`makeSession` 夹具移到 `packages/backend/test/capability-runtime-fixture.ts`。

2026-10-19 实机验收问题、截图编号与下一轮修复状态见 [real-device-acceptance-20261019](real-device-acceptance-20261019/README.md)。

插件公开合同见 `packages/plugin-api/`：它是依赖零实现的 `@gyoungwe/plugin-api` 包，暴露 `DroneHostPort`、能力协商、`drone-result/v3` 结果状态和回执类型、host-neutral analysis contract、版本化 `AnalysisHostPort` registry/loader 合同、research connector/write registry 的 `ResearchConnectorHostLoader`/`ResearchWriteAdapterHostLoader` 合同，以及隔离任务验收 registry 的 `TaskAcceptanceHostPort` 合同。`@gyoungwe/pi-analysis/host` 是宿主唯一的分析 adapter 入口；`npm run check:plugin-api` 会同时检查生成的 UI 插件 API、包产物、临时 tarball 安装，以及已绑定 `../drone-plugins` workspace 是否引用 Drone 源码相对路径。
`packages/plugin-api/src/approvals.ts` 定义公开文件系统权限、审批类别和可选后台模型花费声明，由包根入口再导出；这些类型本身不授予运行时权限。
`packages/plugin-api/src/runtime-agent-slot.ts` defines the invocation-bound native agent slot lease types and `withPluginAgentSlot`, re-exported from `./runtime`.
`packages/plugin-api/src/runtime-config.ts` defines the read-only `config.endpoint` contract (`readPluginEndpointConfiguration`, ready/invalid result union), re-exported from `./runtime`; it passes host errors through with no default fallback. Contract: [WebDAV endpoint](pluginization/webdav-endpoint-contract.md); host resolver and gates are separate.
`packages/plugin-api/src/analysis-lifecycle.ts` defines the additive v1 ledger/command/port/loader contract on `./analysis-lifecycle` and `./runtime`; `analysis-lifecycle-validation.ts` checks plugin result integrity against host inputs, and `analysis-lifecycle-record-validation.ts` validates exact nested v1 JSON shapes. Boundary and current-record compatibility tests live in `packages/plugin-api/test/analysis-lifecycle{,-record}.test.mjs`; host caller migration remains separate.

通用领域可用性只读投影位于 `packages/backend/src/plugins/domain-capabilities.ts`，由组合根登记当前 provider；它是迁移诊断边界，不承载领域实现或替代插件生命周期。
本轮切片的命令回执和剩余边界见[能力发现与 clean-prefix 包验收](pluginization/native-plugin-capability-slice-evidence.md)。

任务级一次授权与自动续作：见 [task-authorization.md](task-authorization.md)（可写目录、总预算、取消与校验边界）。

研究技能包的锁定来源、许可记录、缓存与离线恢复：见 [research-skill-packs.md](research-skill-packs.md)。

云端知识库、科研化产品语言与知识库自动维护的升级方案：见 [knowledge-cloud-research-upgrade.md](knowledge-cloud-research-upgrade.md)。

WebDAV 云端知识库第一阶段实现、读写边界、同步/冲突和离线提示：见 [knowledge-webdav.md](knowledge-webdav.md)。

PR #113 与 1–6 的整合证据、生成物修复和未决风险：见 [PR113 整合审查](superpowers/reports/2026-10-11-pr113-integration-review.md) 与 [PR113 逐项审查](superpowers/reports/2026-10-11-pr113-review.md)。

客户端控件、事件、IPC 行为和科研风格 UI 升级基线：见 [核心客户端 UI 盘点](ui-audit/2026-10-11-core-client-ui-inventory.md)、[设置/知识/WebDAV/研究 UI 盘点](ui-audit/2026-10-11-settings-knowledge-ui-inventory.md)、[白色科研风格覆盖矩阵](ui-audit/2026-10-11-white-ui-coverage.md)、[术语审计](ui-audit/2026-10-11-terminology-audit.md)、[术语改写表](ui-audit/2026-10-11-terminology-map.md) 与 [发布治理和 UI 升级计划](superpowers/plans/2026-10-11-release-governance-and-ui-upgrade.md)。

v0.26.1 的验证命令、生成物检查、资产清单和“先验证再建标签”顺序见 [发布门禁清单](releases/v0.26.1-gate-manifest.json) 与 [验证记录](releases/v0.26.1-validation.md)。

v0.33.0 无证书跨平台资产、发布 run 和 SHA-256 清单见 [发布说明](releases/v0.33.0.md) 与 [资产校验清单](releases/v0.33.0-assets.sha256)。

v0.33.1 公开插件宿主收口与无证书补丁发布说明见 [发布说明](releases/v0.33.1.md)。
v0.33.2 知识库 worker 修复、onboarding 状态和主线指标见 [发布说明](releases/v0.33.2.md)；离线主线评估证据见 [`docs/evals/mainline-2026-10-19.json`](evals/mainline-2026-10-19.json)，本机 arm64/x64 正式资源验收见 [`v0.33.2-knowledge-package.json`](releases/v0.33.2-knowledge-package.json)。
v0.33.3 发布候选的构建后/上传后安装包验收设计与本机 unsigned DMG/ZIP 证据见 [发布说明](releases/v0.33.3.md) 与 [资产验收证据](releases/v0.33.3-asset-validation.json)。
v0.33.4 技能仓库来源卡片、GitHub 限流回退更新检查、市场栏和 macOS 安装包验收见 [发布说明](releases/v0.33.4.md)、[资产验收证据](releases/v0.33.4-asset-validation.json) 与 [P4 UI 验收证据](releases/v0.33.4-p4-ui-acceptance.json)。
v0.33.5 插件门禁收口见 [插件门禁证据](releases/v0.33.5-plugin-gates.json)：包含 Skill 仓库管理、worker 回滚、真实 registry `pi-core@0.1.5`/Pi 1.1.0、native MCP 和深色四视图对照；Pi CLI 版本更新替换、外部 MCP 与交互式 Electron GUI 仍按边界记录。

历史首批 `@gyoungwe` npm 包的版本、tarball、完整性和干净安装验收见 [npm 发布证据](releases/v0.33.0-npm-packages.json)；历史 `pi-knowledge@0.1.1`、`pi-core@0.1.3`、`research-suite@0.1.5` 的 task ownership、onboarding commands、弃用和真实 Pi CLI 回归见 [v0.33.2 Pi CLI 证据](releases/v0.33.2-pi-cli-regression.json)。当前公开版本见下方 registry 快照与本次知识/研究发布记录；历史 `0.1.1` 冲突证据仍保留在 [v1.1 onboarding commands 证据](releases/v1.1-onboarding-commands.json)。

2026-10-21 正式 npm 发布与官方 registry 干净消费者、Pi loader、公开插件宿主验收见 [v1.1.0 npm 发布证据](releases/v1.1.0-npm-packages.json)。
当前公开 registry 版本：`@gyoungwe/plugin-api@1.2.0`、`pi-core@0.1.9`、`pi-knowledge@0.2.1`、`pi-research@0.2.0`、`research-suite@0.1.11`、`pi-analysis@0.1.2`、`pi-evidence@0.1.1`、`pi-connectors@0.1.1`、`desktop-ui-pack@0.2.0`；历史版本证据保留在各 release JSON，不与当前源码 head 混写。
2026-10-23 PR5 Paper2Agent 公共包干净安装与正式 Drone 安装包原生 MCP 回执见 [PR5 真实回执证据](releases/v1.1-pr5-paper2agent-acceptance-2026-10-23.json)。

2026-10-23 PR1 文献雷达真实安装包运行、入库和同日稳定键去重见 [PR1 雷达验收证据](releases/v1.1-pr1-radar-acceptance-2026-10-23.json)。
2026-10-23 v3 T3 合并后真实 macOS 安装包、npm tarball UI 插件三页面挂载与停用恢复见 [T3 UI 验收证据](releases/v1.1-t3-ui-acceptance-2026-10-23.json)。

v1.1 `pi-analysis` 的 0.1.0 历史闭环见 [v1.1 pi-analysis 证据](releases/v1.1-pi-analysis.json)；当前 0.1.2 的公开 registry tarball、安装后 Pi loader、host loader 和宿主验证见 [pi-analysis 0.1.2 发布证据](releases/v3.1-pi-analysis-0.1.2.json)。

v1.1 外部插件仓库的 `pi-evidence`、`pi-connectors`、`desktop-ui-pack` registry tarball、Pi loader 和 Desktop 宿主生命周期验收见 [v1.1 外部插件包证据](releases/v1.1-external-plugin-packages.json)。

Drone 状态链五轮测试原始证据、报告和实现留痕：见 [五轮迭代记录](superpowers/reports/2026-10-04-drone-five-round-iteration.md) 与 [状态链修复设计](superpowers/specs/2026-10-04-drone-state-chain-fixes-design.md)。

任务路由过程看板的列式草图与边界：见 [任务路由过程看板设计](superpowers/specs/task-route-process-board-design.md)、`ui-preview/task-route-process-board.html` 和 `scripts/check-task-route-process-board-sketch.mjs`。

全量历史 PR 模拟用户测试分类与执行规约：见 [simulated-user-testing-plan.md](simulated-user-testing-plan.md)（覆盖 PR #1–#97，九大用户任务分类、63 个核心用例矩阵与下一阶段实施优先级）；测试执行汇总报告见 [simulated-user-testing-report.md](simulated-user-testing-report.md)。

历史 PR 与下一阶段架构整合审计：见 [pr-architecture-upgrade-audit.md](pr-architecture-upgrade-audit.md)（按知识沉淀、通用生信、动态决策、持久化、扩展性和交付硬化分组，并映射到 ResearchCase / KnowledgeSnapshot / DecisionProposal / CapabilityVersion / Evidence 的目标架构）。

科研模拟测试脱敏夹具与大文件规范：见 [research-test-fixtures.md](research-test-fixtures.md)（服务器真实大文件勘查登记、脱敏样本 SHA-256 校验清单、动态大文件合成器与机构登录用例阻塞标记）。

Windows PowerShell 调试桌面 dev：在 `packages/desktop` 中运行 `npx electron-vite dev --remote-debugging-port=9224`；根目录 `npm run dev -- --remote-debugging-port=9224` 的参数不会穿过嵌套的 workspace 脚本。验证 `http://127.0.0.1:9224/json` 返回页面列表后再运行 CDP 冒烟脚本；普通开发仍用根目录 `npm run dev`。

开发态界面标记：`packages/desktop` 中 `npm run dev:tencil` 加载 Tencil overlay（按 `C` 点选元素，标记与截图写入 `DRONE_TENCIL_MARKS`，agent 只读），构建与默认 dev 不受影响，见 [tencil-dev.md](tencil-dev.md)。

## 总览

npm workspaces monorepo，5 个宿主 workspace 包（`shared` / `plugin-api` / `backend` / `compute` / `desktop`）；领域插件包与扩展源码均归外部插件仓库 `drone-plugins`：

```
packages/
├── shared/     IPC 契约层（纯类型 + 通道常量，三方共享）
├── plugin-api/ 插件公开合同（HostPort、能力协商、结果/回执、analysis 与知识 UI 合同）
├── backend/    纯 Node；pi SDK 适配层
├── compute/    远程计算与声明式工作流领域包（TS 包，B3 垂直切片）
└── desktop/    Electron 应用（main / preload / renderer）
```

| 脚本 | 用途 |
|---|---|
| `scripts/measure-desktop-research-baseline.mts` | 单独加载的 pi-research ≠ Desktop 组装；四扩展离线 SDK 基线入口：`node scripts/measure-desktop-research-baseline.mts --mode offline-faux --fixture fixtures/research-desktop-baseline.json --out .local/baseline-runs/desktop-offline.json`（输出须为新路径） |
| Desktop SDK live 基线 | 同一脚本用 `--mode live-sdk --provider ... --model ... --thinking off --base-url http://127.0.0.1:<port>/v1`；只允许本机网关，`DRONE_BASELINE_API_KEY` 仅在运行时提供。 |
| `scripts/check-lint-baseline.mjs` / `check-structure.mjs` | `npm run lint` 的棘轮检查：`any`、非空断言、空块、超 60 行函数，以及超 400 行文件、非 Error 继承、模块级 `let`；基线在 `scripts/fixtures/{lint,structure}-baseline.json`，只降不升（`--update` 只记录下降，遇上升或新条目列出并失败；已有代码原样搬动时用 `--update --allow-moves`，须在 PR 描述里说明） |
| `scripts/check-architecture.mjs` | `npm run check:arch` 的分层规则棘轮检查；基线在 `scripts/fixtures/architecture-baseline.json`，只减不增（`--update-baseline` 只移除已修复条目，遇新违规列出并失败；已有代码原样搬动时用 `--update-baseline --allow-moves`，须在 PR 描述里说明） |
| `scripts/check-zero-domain.mjs` | `npm run check:arch` 的 P6 零领域棘轮；按类别记录宿主领域耦合，`--update` 只缩减 `scripts/fixtures/zero-domain-baseline.json`，有新增则失败且不写入；T636 起全部 8 项计数为 `0`（`status: "ZERO"`），CI `zero-domain` job 显式校验该状态并跑 `packages/backend/test/zero-domain-host-sdk.test.ts` 一轮零插件聊天冒烟 |
| `scripts/verify-desktop-release.cjs` | `electron-builder.yml` 的中性 `beforePack` 钩子：stage `plugin-runtime`、校验 `pi-packages`、就绪可选 `packages/desktop/bundled-preset`（若设置 `DRONE_PRESET_MANIFEST` 则校验）、校验 `research-skills/{nature,scientific}` |
| `scripts/stage-preset.mjs` | 离线预设舞台：读一份 JSON manifest + 本地 `npm pack` tarball，校验 `package/package.json` 的 name/version、可选 SHA-256 与 tar 路径/类型，生成 `packages/desktop/bundled-preset/`（`preset.json` + 归档，已 gitignore）；`--check` 只校验既有输出不写入。不登记根 `scripts`，不点名任何包 |
| `scripts/check-bloat.mjs` | 双仓独立运行的防膨胀棘轮：旧路径禁增、新源码/文档/Skill 体积、生成物及纯瘦身净减；参见 [drone-slimming](../.agents/skills/drone-slimming/SKILL.md) |
| `.githooks/pre-commit` + `scripts/check-staged.mjs` | 防膨胀检查读取暂存区；保留生成物混提、skip、测试超时和结构检查；`prepare` 设置 `core.hooksPath` |
| `scripts/is-main-module.mjs` | 脚本判断“自己是否被直接运行”的唯一入口，按真实路径比较；`is-main-module.test.mjs` 经符号链接实际运行检查脚本，并禁止脚本再自己比较 `process.argv[1]` |
| `.claude/hooks/stop-check.mjs` | Claude Code Stop hook：先跑含未跟踪文件的防膨胀检查，再跑差异 Biome、结构检查和 workspace typecheck |
| `scripts/smoke-backend.mts` | 真实 SDK 冒烟（需 `AI_OPS_API_KEY`） |
| `scripts/smoke-error-events.mts` | 报错系统冒烟：本地 HTTP 伪造 provider（401/429）驱动 SessionService，零凭证离线 |
| `scripts/smoke-subagent.mts` | subagent 冒烟 |
| `scripts/smoke-evaporation-ui.mjs` | 蒸发设置二态 CDP 冒烟（dev 实例带 `--remote-debugging-port=9224` 运行后执行） |
| `scripts/check-report-ui.mjs` | 隔离 Electron 验收：桌面长回答贴底、主动上翻、引用短标题/完整路径/点击、运行记录展开；不调用真实模型 |
| `scripts/check-local-desktop-artifact.mjs` | 本机构建产物验收：不启动 Electron，核对 main/preload/renderer 产物、四视口路由标记、插件启停合同、skill/MCP/connector/memory/结果红线资源；`--strict` 另检查已 stage 的 MCP 资源 |
| `scripts/check-ui-skill-acceptance.mjs` | UI-01 与 SKILL-01 的隔离真实宿主验收：构建并执行内置 UI 插件 bundle，验证 renderer contribution/禁用/重载/持久化；用 pinned Pi SDK + offline faux provider 验证真实 `/skill:` invocation 与禁用反证；输出无凭据 JSON 摘要 |
| `scripts/check-remaining-gates.mjs` | 收口 `MEM-01`、`MCP-01`、`CONN-01`、`REDLINE-01` 的隔离跨实例/SDK/只读连接器/领域门禁验收；输出无凭据 JSON 摘要 |
| `scripts/eval-mainline.mjs` / `fixtures/mainline-questions.json` | 固定 20 题×两轮的本地回答率评估；使用离线 faux provider，统计本地命中、联网次数、引用可解析率和耗时，写入 `docs/evals/mainline-<日期>.json` |
| `packages/backend/test/mem-gate.test.mjs` | `MEM-01` 隔离跨实例 topic memory：`DRONE-MEM-001`、来源回读、stale/changed |
| `packages/backend/test/mcp-connector-gates.test.ts` | `MCP-01` 本地 stdio marker 的启用/真实调用/关闭重载，以及 `CONN-01` 只读唯一词 source receipt 与关闭重试 |
| `scripts/check-scientific-sandbox.mjs` | 在支持网络权限的 Node 中干净安装独立科研扩展，验证禁网、Europe PMC 读取及关闭/恢复；[真实回执](releases/scientific-sandbox-acceptance-2026-10-24.json)，不等同正式 Electron 验收 |
| `scripts/stage-plugin-runtime.mjs` | 校验官方归档摘要并暂存 Node worker、LICENSE 与 Pi schema peer；锁位于 `packages/desktop/plugin-runtime/lock.json`，beforePack 自动调用，生成二进制不入 Git |
| `scripts/check-public-plugin-host.mjs` | 临时 npm prefix 安装公开 registry 包，并通过 Pi loader、进程沙箱代理和 Desktop UI 宿主验收；独立第三方包需另行授权 |
| `scripts/check-protocols-readonly.mjs` | 对公开 Protocols.io 协议页执行无凭据 GET；不执行写入 |
| `packages/backend/test/skill-acceptance-sdk.test.mjs` | `SKILL-01` 真实 Pi SDK + offline faux provider 的 `/skill:research-workflow` invocation、visible skill、provider call 和 `disable-model-invocation` 自动选择反证；显式 slash 的 manual-only 语义 |
| `packages/backend/test/p5-host-prerequisites-sdk.test.mjs` | `Z3` P5 宿主前提的真实 SDK 验收：真实内置包 + 真实插件运行时 + 真实会话 caller context 下的受限 owner 拒绝（无内容身份即无 scope）、按真实安装包内容哈希的 scope 身份、重开会话是新 scope、被撤销的 owner 不再收到事实且未确认的事实留在日志里；真实产物缺失时报 NOT_RUN，绝不 PASS |
| `packages/desktop/scripts/p5-installed-mounts.test.tsx` | `U4` 已安装挂载验收：真实落盘的安装包（`plugin.manifest.json`）+ 真实构建器产出的构建产物 + 真实导入后，三个 artifact surface（`evidence.overview` / `evidence.pane` / `artifacts.card`）同时挂载该贡献，且与宿主自身渲染共存；总开关关闭移除全部挂载、恢复宿主渲染，重新打开恢复挂载；插件停用移除贡献、启用后恢复且恰好一个；只读 caller 的宿主授权一律拒绝；真实产物缺失时报 NOT_RUN，绝不 PASS |
| `packages/backend/test/redline-acceptance.test.mjs` / `npm run check:redline` | REDLINE-01 隔离验收：通过 publication/orchestration/metacognitive 门禁注入缺来源、stale source、数字/方法漂移、重复数不足、断线和权限拒绝；断言阻断原因、差异路径与 sealed audit proof |
| `scripts/check-plugin-api.mjs` | 宿主 DroneHostPort 合同和本地 npm pack 安装→升级→回滚→卸载生命周期验收 |
| `scripts/release-plugin-api.mjs` | 校验发布版本，生成 plugin-api GitHub Release 归档和 SHA256SUMS，并校验回读文件 |
| `scripts/check-pi-compat.mjs` | Pi 1.1.0 锁定全套依赖、latest 与 next 标签的隔离兼容矩阵（含已安装的 pi-analysis、pi-evidence、pi-connectors） |
| `scripts/check-public-plugin-host.mjs` | 从 npm registry 安装三个公开插件包到干净 prefix，验证 Pi loader、工具清单、公开包生命周期和 Desktop UI 生命周期；不调用模型或真实连接器 I/O |
| `scripts/check-market-plugin-lifecycle.mjs` | 离线真实 npm pack/install/update/uninstall 市场 fixture，输出生命周期回执；公开 Pi/Drone registry 包仅在授权的真实宿主运行中验收 |
| `scripts/smoke-channel-watch.mts` | channel-watch 机制冒烟 V1–V6 |
| `scripts/replay-trace.mts` | 事件 trace 离线重放（`--last` 自动找最新；排查 UI 状态问题首选） |
| `scripts/replay-evaporation.mts` | 上下文蒸发离线 replay 调参（误杀率/体积曲线；`--core` 与线上实现同构对比；默认数据指 `.local/replay-data/sessions` 副本，指向正式 `~/.pi/agent` 会直接 abort） |
| `scripts/verify-vertex-auth.mts` | google-vertex 认证链路隔离验证（临时 `PI_CODING_AGENT_DIR`，不碰正式配置）：api_key 路径会 401「API keys are not supported by this API」→ 只有 ADC/服务账号可用 |
| `scripts/verify-vertex-login.mts` | google-vertex 完整登录桥验证：SessionService.login 交互（select 剔除 api-key）→ ADC credential 落盘 auth.json → configured |
| `scripts/repro-full.mjs` | 把 trace 事件序列直接注入 renderer 复现（#185/白屏类问题，手法见 PITFALLS 0.5.0） |
| `scripts/shoot-rail.mjs` | UI 动画 CDP 确定性逐帧截图模板（SessionRail 演示，换场景照抄三步：触发状态 → pause 动画钉 currentTime → captureScreenshot） |
| `scripts/cdp-eval.mjs` / `cdp-shot.mjs` / `shoot-demo-gif.mjs` | CDP 页面单次求值 / 截图 / demo gif |
| `scripts/check-task-route-process-board-sketch.mjs` | 校验任务路由过程看板草图的 Todos 阶段列、代表性过程卡和越界内容 |
| `scripts/test-compute-runner.py` / `scripts/test-compute-runner.sh` | 使用显式真实可执行 fixture 验证 runner 协议、断线后持久化、幂等提交、取消与校验回收 |
| `scripts/test-compute-docker.sh`、`scripts/compute-fixtures/` | 可选 Docker SSHD + 单节点 Slurm 集成 fixture；需用户启动 Docker daemon，不用于生产 runner；细节见 [compute.md](compute.md) |
| `scripts/b3-pipeline/` | 显式 opt-in 的真实 nf-core/rnaseq 3.18.0 test-profile smoke 与 digest-backed provenance；缺 Nextflow/OCI digest 时拒绝提交 |
| `docs/real-rnaseq-execution-plan.md` | 从本地 fixture 到真实 RNA-seq 结果的输入、设计、运行、QC、绘图和写作门禁；禁止把演示产物当科研结论 |

依赖补丁：`patches/` + patch-package（root devDep + postinstall）。目前一处 `thinking-orbs+0.3.1.patch`（移除 IntersectionObserver+visibilitychange 门控，Win11 恢复事件丢失会冻住 rAF）。改法：手改 `node_modules/thinking-orbs/dist/index.{es.js,cjs}` 两份 → `npx patch-package thinking-orbs`；升级该包前重评补丁是否仍需要。

代码分析：根 `knip.ts`（Knip 入口配置，`npm run knip` 只报告）+ devDep `ts-morph`、`@ast-grep/cli`；agent 用法与限制见 AGENTS「代码分析工具」，一次性 codemod 放 `.local/codemods/`。

数据与凭证：用户数据在 `~/.pi/agent/`（sessions/*.jsonl、auth.json、models.json、trust.json、workspaces.json），与 CLI pi 共享；**dev/预览态自动隔离**到 `~/.pi/agent-dev/`（`main/dev-agent-dir.ts`，含五配置种子拷贝）。会话事件 trace 在 `sessions/<dir>/traces/trace-<sessionId>.jsonl`。应用自身数据在 Electron `userData/`：tabs.json、ui-state.json、backgrounds/（renderer 经 `pi-bg://background/<文件名>` 协议加载，main 注册）。

## packages/shared — IPC 契约层

**何时改这里**：新增/修改 IPC 通道或跨进程类型（然后按硬约束四处同步）。

| 文件 | 关键导出 | 职责 |
|---|---|---|
| `src/host-api/index.ts` | `PiApi` | 从 20 个宿主 API 组合 `window.pi` 的类型，经 `@drone/shared` 导出。 |
| `src/host-api/app.ts` | `AppContract`、`AppApi`、`ResourcePreviewResult`、`FigureAnnotation`、`ImportedAttachment` | 应用、文件、项目和偏好设置的 IPC 契约，以及更新状态和原生菜单事件。 |
| `src/host-api/sessions.ts` | `SessionsContract`、`SessionsApi`、`PromptReceipt` | 会话方法与 `sessions:event` 通知；`SessionsApi<"desktop">` 提供 `onEvent`，`PromptReceipt` 表示 prompt 预检结果。 |
| `src/host-api/permissions.ts` | `PermissionsContract`、`PermissionsApi` | 权限设置、会话权限模式、问答、工具审批与项目信任的 IPC 契约。 |
| `src/knowledge.ts` | `KnowledgeApi`、`KnowledgeFlow*`、`KnowledgeCloud*`、`ResearchRun*`、`WikiReview*` 等 | 宿主侧知识与研究运行契约。其中 17 个通用知识契约（`KnowledgeReadRecord`、`KnowledgeGraph*`、`KnowledgeIndexStatus`、`KnowledgeJob`、`KnowledgeOverview`、`KnowledgePage`、`KnowledgeLinkRef`、`KnowledgeNoteLinks`、`KnowledgeAnswerMetric`、`KnowledgeBinding`、`KnowledgeRecentNote`、`WikiReviewItem` 等）由 `@gyoungwe/plugin-api/knowledge` 拥有，本文件只做 re-export，不再保留第二份本地定义；依赖方向是 shared → plugin-api，plugin-api 不反向依赖 shared |
| `src/host-api/background-jobs.ts` | `BackgroundJobsContract`、`BackgroundJobsApi`、`P5BackgroundStatus` | Desktop-only contract for per-workspace status, enablement and daily token limits. |
| `src/host-api/resource-briefs.ts` | `ResourceBriefsContract`、`ResourceBriefsApi`、`ResourceBriefInput/View/Generation`、`resourceBriefKey`、`RESOURCE_BRIEF_BATCH` | 资源简介薄层：读已有简介、用轻量摘要模型逐条补齐（每次 ≤6 条，没设模型返回 `unavailable`）、用户改写（不被模型覆盖，清空交回模型）。 |
| `src/host-api/signing.ts` | `SigningStatusSchema`、`SigningStatus` | 宿主签名状态（T671）：`ok / keychain-unavailable / key-unreadable`；方法挂在 `HandoffsContract`（`signingStatus`、`resetSigningKey({confirm:true})`、`markHandled`），用户发频道消息在 `DispatchContract.postChannelMessage`。三个写方法只认主窗口主框架。 |
| `src/host-api/` | `defineDomain`、`SessionsContract`、`AppContract`、`PermissionsContract`、`PackagesContract`、`PluginRoutesContract`、`ComputeContract`、`DecisionsContract`、`InstitutionalContract`、`SubagentsContract`、`UiPluginsContract` | TypeBox Host API 域契约；供 desktop bindContract 与适配器复用；`ComputeContract` 覆盖主机登记、健康、作业日志、终端和引导状态，远端副作用由 backend adapter 继续做授权门控；`DecisionsContract` 提供项目决策账本的列表、撤销和人工确认；`PluginRoutesContract`（`plugin-routes.ts`）以中立 `pluginRoutes:invoke`/`pluginRoutes:event` 承载 knowledge/daily/zotero 路由组，`window.pi` 保留 plugin-api 2.x 的 `invokeKnowledge`/`invokeDaily`/`invokeZotero`/`onKnowledgeEvent` 名称；`AppContract` 的 vault 根与技能包更新走 `app:managedVaultRoot`、`skillPacks:*`；机构访问保留 desktop 权限；`SubagentsContract` 覆盖会话内子智能体列表、派发、中止与运行记录 |
| `src/contracts.ts` + `src/research-contracts.ts` | `VersionedRecord`、`ResearchCase`、`KnowledgeSnapshot`、`CapabilityRequest/Version`、`DecisionProposal/Decision`、`RunAttempt` | P0 统一版本合同、SHA-256 内容校验和旧 AnalysisContext/PlanProposal/EvidenceCheckpoint 的无副作用迁移；未来 schema fail closed，RunAttempt 从 unknown 恢复必须显式回到 queued，迁移不会继承执行授权；`contract-hash.ts` 保持浏览器可用 |
| `src/compute.ts` | `ComputeHost`、`ComputeAuthorization`、`ComputeBudget`、`checkComputeAuthorization` | 远程主机/作业/终端/引导共享 schema，以及任务计算范围、路径和预算的 fail-closed 检查；B1 runner 通过稳定 adapter 接入 |
| `src/barrel-shadowing.test.ts` | — | 验证共享入口的九个显式知识契约导出解析到 `@gyoungwe/plugin-api/knowledge`，而不是宿主本地声明 |
| `src/session.ts` | `SessionMeta`、`SessionStats`、`AvailableModel`（可选 `thinkingLevels`/`imageInput`，缺省 fail-open）、`SessionEvent`、`SessionMessage`、`UiState`、`PermissionRequest`、`PermissionMode`（default/fullAccess）、`TrustRequest`、`LoadedResources` 等 | 会话/事件跨进程类型。`SessionEvent` = pi `AgentSessionEvent` ∪ Drone 自有 UI 事件（`subagent_mutex`/`stream_guard_tripped`/`model_wait`/`subagent_run`/`extension_notification`，不进 trace；扩展通知直送 toast，保留主/子 session 身份）；`SessionMessage` union：user/assistant（均带 `entryId` 供 fork/撤回；user 专属 `skill`/`sourceText`）+ `role:"image"`（show_image 回放）+ `role:"subagent"` |
| `src/transcript/` | `reduceEvent`、`messagesToUIMessages`、`buildChatRows`、`deriveTurnChanges`、`deriveTurnTimings` | **UI 消息状态机（桌面共用同一份）**：`types`（UIMessage/StreamingState 等）、`helpers`（事件载荷解析）、`reducer`（pi 事件 → UI 状态）、`mapping`（历史回放）、`parse-patch`（unified diff 结构化解析）、`turn-files`（按轮聚合文件变更）、`turn-timings`（按轮计时派生 + runEndedAt 定格）、`chat-rows`（行序列分组 + 轮末行定位规则）、`meta-summary`（工具语义分类统计） |
| `src/process-lanes/` | `deriveProcessEvents`、`deriveProcessLaneState`、`deriveProcessLaneTurns`、`estimateProcessLayout`、`PROCESS_DEMO_STEPS` | 公开 transcript 事件到六泳道位置的纯归约器与布局投影；状态只消费可见回执，不读取私有思维或写入任务、研究、引用账本 |
| `src/errors.ts` | `UiError`、`classifyLlmError`、`buildLlmUiError`、`buildStreamGuardUiError`、`DETAIL_MAX_LENGTH` | 统一报错信封：错误卡数据源（live reducer / 历史回放 mapping / Composer 内联共用）；`classifyLlmError` 按 401/429/context/网络模式分类，误判只影响标题措辞 |
| `src/ui-plugins.ts` | `UiPluginManifest`、`UiPluginInfo`、`UiPluginsConfig`、`KNOWN_UI_SLOTS`、`KNOWN_UI_REGIONS`、`UI_PLUGIN_ANCHORS` | UI 插件跨进程类型：manifest（slots/contributions/headless 三选一）/ 扫描合成信息 / 持久化配置 / 事件载荷；`KNOWN_*` 供 main 校验，与 renderer `plugins/slots.ts` 对齐（registry.test.ts 断言） |
| `src/packages.ts` | `CatalogPackage*`、`PackageLifecycleReceipt`、`SessionPackageVersion` | Pi 社区目录、操作回执与会话版本。`packageLifecycleForReview` 投影市场详情用的脱敏阶段。 |
| `src/plugin-sources.ts` + `resources/first-party-packages.json` | `FIRST_PARTY_PACKAGES`、`DRONE_PLUGIN_PACKAGE_NAMES`、`DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES`、`DRONE_PLUGIN_METADATA`、`dronePluginSource`、`mergePiPluginSources` | 静态第一方目录已清空（`{"packages": []}`，T635，`hostCatalogEntries: 0`）：四个清单常量恒为空数组/空对象，仅作为公开形状保留到下一破坏性版本。第一方包改为动态：`@gyoungwe/*`（除 `plugin-api`）由 backend `first-party-releases.ts` 按 GitHub Release 解析（跟随分页，取本宿主能运行的最高正式版，见 `release-compatibility.ts`）、未发布即 `unavailable`，插件页按已安装包与已配置包列出；各包在自己的 manifest 里声明能力。`plugin-sources.ts` 另导出 pi.dev/Drone 两个来源的投影合并 |
| `src/settings.ts` | `ProviderInfo`、`CustomProviderInput`、`KNOWN_APIS`、`LoginAuthPrompt/LoginEventPayload` 等 | provider 设置类型（含订阅登录 OAuth 镜像） |
| `src/subagent.ts` | `SubagentRunData`、`extractSubagentRuns`、`isSubagentToolName`、`SubagentPanelRun`/`SubagentPanelAgent`/`SubagentDispatchInput`、`SUBAGENT_DISPATCH/RESULT_CUSTOM_TYPE`、`subagentRunDataFromPanelRun` | 子代理结果提取（结构检测不依赖工具名；single/parallel/management 三形态），backend 历史映射与 renderer 共用；面板派发（会话内专属调用）的运行记录 / 快照 / 派发输入 / 会话文件记录解析，见 [subagents-panel.md](subagents-panel.md) |
| `src/skill-invocation.ts` | `parseExpandedSkillInvocation`、`formatSkillCommand` | 成功展开的 skill 调用展示投影：严格匹配 SDK canonical producer 格式，提取安全 name/args；backend 命名/撤回与 renderer 实时映射共用 |
| `src/todo.ts` | `TodoItem`、`TODO_TOOL_NAME`、`extractTodos` | todo 工具契约（backend 注入与 renderer 面板共用） |
| `src/example-tasks.ts` + `.json` | `EXAMPLE_TASKS`、`exampleTaskForDirection`、`composeExampleTaskPrompt`、`missingExampleTaskInputs` | 六方向内置示例任务（数据 + 首条消息组装纯函数；不建任务、不写文件）；说明与新增方法见 [example-tasks.md](example-tasks.md) |
| `src/permission-settings.ts` | `PermissionSettings*`、`PermissionProbe*`、`PERMISSION_SELF_PROTECTION_PATTERNS`、`PERMISSION_KNOWN_TOOLS` | 设置 → 权限 面板的 IPC 形状（快照 / 保存输入与结果 / 试算 / 审计尾部）+ 自保护模式常量；backend 校验与 renderer 编辑模型共用；见 [permissions-settings.md](permissions-settings.md) |
| `src/update.ts` | `UpdateState` | 自动更新事件载荷（`available.manual=true` = 当前构建无法自动安装，跳 release 页） |
| `src/marquee-motion.ts` | `tailOffsetForWidths` | 流式正文 tail-follow 位移纯函数（无 DOM，可单测） |

## P5–P10 knowledge / reliability map

| Area | Files | Responsibility |
|---|---|---|
| Zotero literature | `packages/extensions/src/zotero-literature.ts` → `.pi/extensions/zotero-literature.mjs`; built-in `@gyoungwe/pi-research` managed runtime; `skills/zotero-literature` | The in-process extension keeps `/zotero-setup`, `research_setup_zotero` and the `zotero_item` verifier. Only the managed runtime registers `research_zotero_status/save/update`, including MCP family metadata and receipt `details.cards`; Zotero owns PDFs/metadata and Vault paper notes remain citable knowledge. |
| Topic lifecycle | `../drone-plugins/packages/pi-knowledge/src/core/topic-memory.ts` + `.pi/extensions/obsidian-workbench.mjs` | bounded Vault+project topic memory, continuation/resume, stale-source checks, proposal/artifact linkage; memory is navigation only |
| Specialist orchestration | `../drone-plugins/packages/pi-knowledge/src/core/{specialists,specialist-host,orchestration-policy}.ts` + `backend/src/knowledge/specialist-runner.ts` | deterministic dispatch decisions, queue/concurrency/run/tool/token/reported-cost budgets, cancellation-safe isolated workers |
| Human management | `../drone-plugins/packages/pi-knowledge/src/core/ui-service.ts` + desktop knowledge IPC/preload + `packages/desktop/src/renderer/src/plugins/knowledge-api.ts`；页面位于 `../drone-plugins/packages/desktop-ui-pack/ui/knowledge/{SemanticManagement,TopicManagement}.tsx` | semantic settings/index batches and project-scoped topic browsing/archive/resume；UI 只经公开 `window.DroneUI.knowledge` 调用宿主，按 `invoke(operation, input)` 中性路由，操作名由宿主路由表裁决 |
| Knowledge loop | `extensions/src/internal/knowledge-extension.ts`（`LOCAL_FIRST_GUIDANCE` 每轮引导：本地优先 → 联网 → `research_deposit_knowledge` 按 paper/software/method/idea 沉淀 → 带来源回答）+ `../drone-plugins/packages/pi-knowledge/src/core/wiki-review.ts`（`autoApplyWikiProposal`：自动审核模式下新页面 / Agent 生成过的页面直接写入，人工改过的页面仍待审核） | 知识闭环；Library 新增 `Ideas` 类型（三处 profile 定义同步：`vault-profiles.ts` / `vault.ts` / `vault-layout.ts`） |
| Knowledge reuse lifecycle | `../drone-plugins/packages/pi-knowledge/src/core/reuse.ts` | 将真实来源 receipt 聚合成带 project/workspace、证据等级、Analysis/Evidence checkpoint 引用的 `KnowledgeSnapshot`；按 freshness、方法/参考/输入 manifest 与上下文门禁复用，并通过可注入存储端口维护可复用索引 |
| Observability | `shared/src/transcript/run-inspector.ts` + Desktop `RunInspector` | retrieval counts/fallbacks, public specialist stop reasons, actual read paths; no private chain-of-thought |
| Release gates | `scripts/{benchmark-semantic,stress-knowledge,check-upgrade-release,check-packaged-desktop,check-ui-skill-acceptance,check-remaining-gates}.mjs` + `packages/backend/test/mcp-connector-gates.test.ts` | synthetic stress, production-pipeline benchmark, consolidated gate, isolated packaged-app smoke, UI/skill real-host acceptance, MCP marker and read-only connector close/reopen acceptance |

## 外部 `pi-knowledge` 源码包

`@gyoungwe/pi-knowledge` 的 canonical runtime source 位于绑定的 `../drone-plugins/packages/pi-knowledge/`：`src/core/` 保存知识领域源码与测试，`src/extension/` 生成 native Pi 入口和 worker，`src/maintenance/` 提供自动维护纯函数，`src/host.ts` 是 Drone backend 的唯一 host API。Drone 通过 v2 `plugins.lock.json` 锁定 Release 源提交和资产 SHA-256，默认下载并验证 Release tarball 后复制到 `vendor/plugins/pi-knowledge/`；宿主不再保留 `packages/knowledge` 或知识 worker 源码。

知识入库标准（`drone-note/1`）：`ingest-policy.ts`（知识 / 运行结果 / 临时内容九条有序分类规则）、`ingest-frontmatter.ts`（frontmatter 模式、受限 YAML 解析、校验与确定性序列化）、`ingest-identity.ts`（DOI / PMID / arXiv / ISBN / URL 规范化、去重键、内容与结论哈希）；均为纯函数，尚未接入写入路径。规范见 [knowledge-ingest-standard.md](knowledge-ingest-standard.md)。

## 外部任务 owner 与通用宿主装配

任务状态机、guard、acceptance registry、规范化、授权续作及 SDK checkpoint 恢复由 `../drone-plugins/packages/pi-core/src/task-runtime/` 和 `src/milestone-plan.ts` 拥有。标准 Pi 根入口与版本化 `taskHostLoader` 使用同一 owner 构造器；每个 native session 拥有独立 registry/journal，官方 Pi event bus 只在同一会话内路由版本化声明与当前 journal。知识/Zotero 扩展声明验收器，不再创建任务引擎。Desktop 不再在启动时发现 `taskHostLoader`：pi-core 作为只读内置包经 `dist/managed-runtime.mjs` 受管运行（`taskGrants`/`workspaceRead`/`requires.knowledge`/`consumes.acceptance`），真实安装包验收见 `backend/test/builtin-core-acceptance-sdk.test.mjs`（用户操作与内置 UI 见同前缀的 `-user-actions`/`-ui` 两个测试，共用 `test/fixtures/builtin-core.mjs`）。backend 不再装配任务 owner：`taskHostLoader` 选项、inline task factory 与 `drone:task-write-consent`/`drone:task-read-check` 旧桥已删除，任务写入只认宿主签发的任务授权（`taskWriteRoots`）。

宿主不再进程内创建任务 owner；没有启用内置 pi-core 时任务能力 unavailable，无本地引擎回退。`packages/extensions/src/internal/runtime/` 仅保留旧扩展仍使用的通用 scheduler/slot/tool 声明机制；`packages/tasks`、compiled runtime、反向 workbench handler 和 acceptance collector 已删除。已发布 `plugin-api/tasks` 的旧 helpers/字段保留 1.x 类型兼容，不作为生产 owner。

规则回归位于插件 `packages/pi-core/test/task-runtime/`，宿主的 `test/builtin-core-*-sdk.test.mjs` 检查内置安装包、生产 SessionService、独立会话、停用与重新授权，`test/task-plugin-activation-sdk.test.mjs` 检查未装任务包时的基础权限。任务 UI 已同包，整个可选 native 包生命周期和正式安装包验收仍未完成。

`backend/test/task-manifest-session.test.mjs` checks the independently bundled knowledge extension's read-only declaration in two standalone host runtimes, without a task owner. Task guard behavior belongs to pi-core; this host test does not verify managed idempotency.

## packages/research — 已退役（D-P7-7 = 4A，2026-11-26）

`@drone/research` 与其 Protocols.io、SRA、OSF、Zenodo 连接器已删除；宿主只保留 `@drone/shared` 的连接器/写入端口合同，以及 backend `ResearchResourceService`、`ResearchWriteService` 的启停、审批、预留与审计门禁（测试用 `packages/backend/test/research-host-fixture.ts` 的最小替身）。需要时在 `pi-research` 中重新提供。`check-bloat` 冻结、`check-zero-domain` 与 native-plugin-boundary 守卫继续拦截该包重新进入宿主。

知识项目身份：`@gyoungwe/pi-knowledge/host` 导出的 project identity 是唯一解析器（日常空间会话选择 `/project` → 工作区 `knowledgeProjectId` → 目录派生 `<目录名>-<sha10>`，无 `research-workbench` 回落）；`research_loop`、`research_deposit_knowledge`、`research_summarize_run`、来源 / 讲解归档、知识检索范围与 WikiSkill 共用。规则与旧笔记迁移见 [knowledge-project-identity.md](knowledge-project-identity.md)。

## packages/compute — 远程计算与工作流领域包（B1–B3 / B5c / B7）


`@drone/compute` 只依赖 `@drone/shared` 与 Node 标准库，遵守 R7；它不连接 Electron、Pi SDK、backend 或真实集群。`src/types.ts` 定义 B1 runner-facing `WorkflowSpec`、B3 `ComputeWorkflowSpec` 与 B5c 的先验/注册/失败检索端口；`src/workflow.ts` 提供模块目录、类型/环检查、稳定哈希和提交前注册门禁；`src/nextflow.ts` 将已批准图编译为 DSL2 和配置，并通过注入的 runner 做 `-preview`；`src/repair.ts` 提供仅修改声明式 spec 的有界（最多三次）自主修复循环与“我替你决定的”决策记录；`src/executor.ts` 暴露 direct/Slurm 的 argv seam；`src/rnaseq.ts` 提供固定 nf-core/rnaseq 3.18.0 revision、官方 test profile 与已解析容器 digest 记录；`src/qc.ts` 解析 MultiQC 并保留 `reviewed=false`、`qcVerified=false`、`scientificallyVerified=false`；`src/provenance.ts` 提供可适配到 `@gyoungwe/pi-research/host` 的远程执行声明并拒绝未解析 digest；`src/runner.ts`、`jobs.ts` 只定义固定子命令和状态机，真实 SSH/Slurm 由宿主适配层接入。部署资源 `packages/backend/resources/compute-runner/runner.py` 实现同一 stdin JSON 协议的 POSIX/Windows runner。

B7 的数据集、样本表、分析计划、功效/MDE、公共数据校验和确定性 RO-Crate 实现在 `src/dataset.ts`；宿主把设计合同放入任务授权并以合同哈希绑定。远端 transport、桌面投影和本地/ Docker/Slurm fixture 的运行说明见 [compute.md](compute.md)。

## packages/inquiry — 研究状态层领域包（B5a）

`@drone/inquiry` 只依赖 `@drone/shared`，遵守 R8。`src/models.ts` 定义产物、发现、问题/假设、分析尝试、Agent 决策与异步重跑账本；`src/lineage.ts` 校验安全路径、checksum、引用和血缘环；`src/provenance.ts` 提供最多 20 层父链的无正文来源投影；`src/reproducibility.ts` 提供代码指纹 + run-provenance 三态纯判定；`src/storage.ts` 提供宿主可注入的账本存储接口，并附带排序稳定、原子写入的文件适配器与 Node 22 `SqliteInquiryStorage`，schema v2 将旧 v1 与早期重跑记录迁移并保留读取兼容；`src/workspace.ts` 提供 `runs/` 冻结后只移动的晋升计划、索引页和只读清理 dry-run；`src/service.ts` 汇总宿主调用，撤销决策只标记账本与下游产物待复核，不触发外部写操作，并提供授权异步重跑。backend 的 `services/inquiry.ts` 通过 `canonicalProjectId` 将真实工作区 realpath 作为桌面项目账本键，按项目懒创建隔离 SQLite，并通过宿主注入的 compute/task/扩展成功回执登记已校验的 artifact/attempt/decision、串行化事件写入并提供项目只读快照；旧单账本由 StorageRegistry 以只读 preserve 条目登记。shared `host-api/inquiry.ts` → desktop `main/ipc/inquiry.ts` → preload → `ArtifactsPane` 提供来源展开、三态徽标和重跑入口，Electron IPC 的 decisions.list/revoke/confirm 与任务面板复用该只读投影。

## packages/discovery — 已退役（B5d–B5f）

`@drone/discovery` 已删除；内核、探索、批评、多路径和评测的领域实现由 `@gyoungwe/pi-discovery` 拥有。宿主保留执行与持久化端口，未装配插件时不回退到旧实现。评测数据与外部缺口说明见 [research-evaluation.md](research-evaluation.md)。


## packages/extensions — 已退役（P6 Wave C2，T636）

`packages/extensions/**`、`.pi/extensions/**`、`.pi/skills/**` 与 `packages/desktop/src/main/research-bundle.ts` 已全部退役删除，相关领域能力均由外部 `drone-plugins` 插件包通过受管运行时或可选随包预设提供。

## 外部 `pi-knowledge` 包 — 原生 Pi 知识插件（PR-3 / PR-4）

`pi-knowledge` 的源码权威版本位于 `drone-plugins/packages/pi-knowledge/`（GitHub `Gyoungwe/drone-plugins`）。当前宿主 v2 锁固定 GitHub Release 0.3.1 的源提交与资产 SHA-256；npm 安装和宿主 staging 使用相同 Release URL 与字节。插件负责 manifest、host 声明、native extension、worker 和 maintenance；`src/core/maintenance-topic.ts` 负责绑定 revision、canonical/mirror CAS 更新与回读。保留双方历史的整合已恢复同包 `ui/`、`src/native/` 和 `src/desktop/`；CLI/Desktop canonical 审核算法和 scoped IO 位于 `src/core/wiki-review{,-ports,-node}.ts` 与 `src/desktop/review-storage.ts`，history/undo 已通过真实受限进程验收；完整 hooks/proof、模型审核、其余 surfaces 与正式安装包 GUI 继续按 P2 跟踪，不因包构建通过而完成。Drone 暂保留端口、IPC、挂载/回退和旧资源装配。

PR-4 历史入口曾在同一入口注册 `knowledge_search`、`knowledge_read`、`knowledge_deposit` 与 `knowledge_answer_context`：本地 Vault 检索优先，命中不足时只报告 `pi-web-access` 能力并提示保留真实来源；读取回执含出链/反链且同路径同哈希重读返回 `already-read`；搜索默认 6 条、片段最多 300 字；沉淀复用现有 `depositKnowledge` 合同并覆盖 paper/software/method/idea 四类；`knowledge_status` 返回稳定的一行 revision 摘要。该 PR-4 原生闭环在 0.2 迁移时已移除，旧夹具 `scripts/smoke-pi-package.mjs` 随 2026-10-29 修订删除；现由 `scripts/check-pi-package-format.mjs`（`npm run check:pi-package-format`）以官方 Pi 包管理器解析并加载锁定包，检查加载无错、声明技能可发现、配置后 Drone 清单声明的工具全部注册，不验证领域闭环。

## 外置 pi-core — 原生 Pi 核心插件

插件仓库 `packages/pi-core/` 拥有工具、项目记忆、native runtime 和 milestone 校验；host loader 通过公开 client 合同接入。宿主旧源码和重复测试已删除，插件仓库保留原历史、同名测试及严格干净消费者 tsc。`scripts/build-pi-core.mjs` 现在只验证 Release 锁、fetch receipt、产物哈希与公开声明；`scripts/smoke-pi-core.mjs`、`scripts/check-pi-compat.mjs` 消费 `vendor/plugins/pi-core/`，不再构建宿主副本。`scripts/check-core-artifact.test.mjs` 验证无旧源码的锁定产物边界；pi-core 和 pi-research 在 `plugins.lock.json` 标 `builtin: true`：`scripts/fetch-plugins.mjs` 把锁定产物放进 `packages/desktop/plugin-packages/node_modules`，electron-builder 原样带到 `<resources>/plugin-packages/node_modules`（只读），`scripts/check-builtin-plugins.mjs` 在 beforePack、CI 和发版 `--packaged` 检查逐字节一致；UI 插件 manager 把它作为第二个受管根扫描（`ui-plugins/managed-roots.ts`），默认启用、不可卸载、用它的 UI 开关停用，启用时 native 入口经 `PluginNativeIntegration.extensionPaths()` 每次会话加载。backend 的真实安装包回归位于 `test/builtin-core-acceptance-sdk.test.mjs`。当前 core 0.3.0 与 research 0.4.1 均从锁定 Release 安装；不再以旧 registry 版本 bootstrap。

Discovery 领域实现位于插件 `pi-discovery/src/service.ts` 与 `src/domain/`，宿主 `backend/src/discovery/service.ts` 仅注入授权、惰性 container runner 和项目绑定 Inquiry，调用类型在 `discovery/contracts.ts`，宿主输入与原子 JsonStore 在 `discovery/host-input.ts`，runs 文件边界在 `discovery/run-files.ts`。无插件时操作返回 `DISCOVERY_UNAVAILABLE` 错误，存储保持未登记；旧共享 journal 保持字节并报告 unassigned，不自动冒认项目。候选同包原生工具读取当前工作区真实 journal，见 [writer→SDK 回读证据](releases/native-plugin-discovery-readback-2026-10-28.json)；取消、关闭和 dispose 等待自有容器销毁并向 daemon 回读，见 [真实资源关闭证据](releases/native-plugin-discovery-cleanup-2026-10-28.json)。Desktop/native 共享 owner、原生执行、Inquiry 和完整 B5 GUI 仍未完成。

## `@gyoungwe/pi-analysis` — 原生 Pi 分析插件（V1.1-A 已完成）

`../drone-plugins` 的 `main=dc6d52007bcf2fe35579b83e5a2bac2250768619` 是 `@gyoungwe/pi-analysis@0.1.2` 的源码权威位置。该版本提供 `host` entry 和版本化 registry/loader，Drone backend 以精确 `0.1.2` 依赖消费 `@gyoungwe/pi-analysis/host`，三个本地 analysis adapter facade 已删除；公开 tarball、全新 prefix 安装、完整 Pi 1.1.0 loader 发现和宿主 host loader 验收见 [pi-analysis 0.1.2 发布证据](releases/v3.1-pi-analysis-0.1.2.json)。

## `@gyoungwe/pi-evidence` — 原生 Pi 证据插件（V1.1-E 已完成公开宿主门禁）

源码权威位置是绑定的 `../drone-plugins/packages/pi-evidence/`（历史验收源码基线 `main=dc6d52007bcf2fe35579b83e5a2bac2250768619`）。公开 `0.1.1` tarball 的 shasum/integrity、干净 prefix 安装、只读工具注册和 Pi 1.1.0 loader 发现均通过；宿主验收由 `scripts/check-public-plugin-host.mjs` 执行。宿主 composition root 仍负责字节采集、持久化、分支工作区和 replay runner；真实文件写入和科研结论门禁不由该包承担。

## `@gyoungwe/pi-connectors` — 原生 Pi 连接器插件（V1.1-C 公开宿主门禁已完成）

源码权威位置是绑定的 `../drone-plugins/packages/pi-connectors/`（历史验收源码基线 `main=dc6d52007bcf2fe35579b83e5a2bac2250768619`）。公开 `0.1.1` tarball 的 shasum/integrity、六类只读 connector descriptor、2 个元数据工具、干净安装和 Pi 资源加载均通过。实际网络、凭据、写入、回读与删除仍由宿主组合根通过 `ConnectorExecutionPort` 实现；Protocols.io 继续保持只读，真实外部服务 I/O 不在本次门禁中宣称通过。

## 外部 pi-research — 原生 Pi 与宿主研究核心

`../drone-plugins/packages/pi-research/` owns research evidence, archives, receipts, provenance and Zotero algorithms. Drone consumes its public `host` entry and ships the lock-verified package as a read-only built-in. The existing `drone-research-ui` switch enables/disables its UI and managed native entry; capability writes still require host authorization. Its managed runtime exclusively registers `research_zotero_status`, `research_zotero_save` and `research_zotero_update`; Web API keys use plugin credentials. The host Zotero service retains status/local authorization only; retired Web API IPC returns unconfigured and rejects writes with plugin credential instructions, without reading the retained secret file. `zotero-save-tool.test.mjs` checks managed receipt/cards into KnowledgeFlow; `tool-manifest-fixture.mjs` reads shipped managed metadata; the credential and acceptance-role SDK fixtures consume the staged built-in offline. Setup and the legacy acceptance verifier stay in `packages/extensions/src/zotero-literature.ts` until P3.

本轮边界、未完成的账户/安装包验收见 [研究迁移状态](research-migration-status.md)；获授权的 Zotero 本机单条创建/回读/删除/回读见[闭环证据](releases/zotero-local-roundtrip-2026-10-24.json)；独立科研扩展与 Exa HTTP MCP 的真实回执见 [外部验收](releases/scientific-external-acceptance-2026-10-24.md)。

## `@gyoungwe/research-suite` — 外部原生 Pi 聚合包（PR-7）

源码权威位置是绑定的 `../drone-plugins/packages/research-suite/`（本轮 PDF 运行时修复 `b5addb1`，发布证据见 [剩余验收](releases/remaining-closure-2026-10-26.md)）；宿主仓库不再保留该包、workspace lock 条目或聚合包专属检查脚本。当前公开版本为 `@gyoungwe/research-suite@0.1.11`，捆绑 `plugin-api/pi-core/pi-knowledge/pi-research`；旧 `0.1.1` 已标记“与 pi-core 冲突，无法启动”。插件仓库负责 manifest、`bundleDependencies`、tarball、安装 smoke 和 Pi CLI 回归；宿主只通过已发布包的兼容矩阵和公开插件宿主检查验证加载结果。`/drone-doctor` 和 `/drone-example` 由 `pi-core@0.1.9` 提供，本次真实矩阵见 [剩余验收](releases/remaining-closure-2026-10-26.md)，历史矩阵证据见 [v1.1.0 npm 发布证据](releases/v1.1.0-npm-packages.json) 与 [PR5 真实回执](releases/v1.1-pr5-paper2agent-acceptance-2026-10-23.json)。

## packages/backend — pi SDK 适配层

纯 Node，不依赖 Electron。唯一 import pi SDK 的包，运行时值导入收敛在 `session-engine/**`；会话实现由 `session-service.ts` 持有，host 经 `BackendServices.sessions` 接入。

```
src/
├── index.ts            barrel
├── session-service.ts  会话实现：会话生命周期 + 各域委托（host 经 BackendServices.sessions 接入）
├── json-store.ts       统一 JSON 持久化原语
├── slash-commands.ts   斜杠命令清单（纯函数）
├── log.ts              结构化日志
├── session/            registry / naming / messages / trace+traces / extension-errors / event-slim+stream-guard / rates / ui-context
├── permissions/        index(barrel) / bash-chain / pattern / config / settings / tmp-zone / irreversible / gate / extension / audit
├── project/            trust / trust-loader / workspace-store / files
├── settings/           settings / model-prefs / login
├── packages/           admin / catalog
├── discovery/          B5d–B5f 内核容器运行、探索预算、独立批评、多路径与评测的 backend 组合根
├── session-engine/     Pi SDK 运行时边界与原生 provider（含 Google Antigravity）
├── services/           approvals / compute-data-design / compute-experience / compute-preflight / institutional / packages / permissions / project-trust / session-lifecycle / session-permissions / subagents / zotero（域服务，组合根暴露）
├── research-root.ts    研究 workbench 打包资源根解析（开发树与 extraResources 共用）
└── tools/              show-image / todo / todo-reminder / webfetch / subagent / context-evaporation / channel-watch / bio
```

| 文件 | 关键导出 | 职责 |
|---|---|---|
| `src/create-backend.ts` | `BackendServices`、`createBackend` | 组合根：注入每 host `DroneRuntime`，组装 session、knowledge、zotero、institutional、subagents、mcp、settings、models、login、packages、permissions、approvals、B5 discovery 与 B7 data-design 服务；compute preflight/experience bridge 通过显式 host 端口接入，desktop IPC 优先消费这些端口 |
| `src/session-service-port.ts` | `SessionServicePort` | Defines the host-facing session boundary, re-exported by the composition root. |
| `src/plugins/public-exports.ts` | Plugin runtime, capability and caller exports | Collects the existing public plugin exports for re-export through `src/index.ts`. |
| `src/storage/host-signing-key.ts`、`src/handoffs/{signature,store,analysis-result,delivery-gate}.ts` | `HostSigningKey`、`HandoffStore`、`DeliveryGate` | 交接记录签名（T666）：宿主密钥经 `safeStorage` 加密存在 userData，对外只有 sign/verify；闸门只认签名有效、编号与文件名一致、且是本进程最新写下的记录；`analysis-results/<UUID>` 形状目录里找不到有效记录一律拒绝。没有可用钥匙串时分析与审核 bot 当草稿。流程闸门，挡不住会解出密钥重签的进程，见 PITFALLS |
| `src/dispatch/service.ts`（`postUserMessage`、`resolve`）、`src/handoffs/recorder.ts`（`markHandled`） | `DispatchService`、`HandoffRecorder` | T671：用户从界面发频道消息（分派器同一清洗、超 4000 字拒绝、宿主签名写进 `inbox`、首行只点名一个 bot）；交接「已处理」`handled:{at,submittedAt}` 在签名覆盖的记录里，晨间简报与任务书卡共用这一个标记（`resolve` 写进交接记录，`catchUp` 按它过滤）；`HostSigningKey.reset()` 只换打不开的密钥、并发合一，见 PITFALLS |
| `src/handoffs/{candidates,candidates-tool}.ts`、`shared/src/host-api/handoff-evidence.ts`、`desktop/resources/bots/{literature,knowledge}.md` 与六份方案、`main-candidates` | `evaluateCandidates`、`decideCandidate`、`makeHandoffCandidatesTool` | T676：文献 / 知识 bot 只读放开（子会话工具只列插件只读子会话真有的读工具）；想留的研究笔记、Wiki 建议、Zotero 条目只能放进回报的 `candidates`（每条至少一条合格来源，签名覆盖）；主会话 `handoff_candidates` 列出、采纳时宿主 `explicit` 当场问（完全放行也问），决定记 `adoptions`（只认当前回报的 `submittedAt`），签名核对不过一律拒绝；T678 起研究笔记由宿主写进 `research-notes/`（`note-writer.ts`：O_EXCL 新建、拒绝链接目录），Zotero 条目必带结构化 `zotero` 字段、由宿主只按声明字段组装后经 `ctx.executeTool` 调 `research_zotero_save`（`zotero-candidate.ts`、`candidate-adoption.ts`），写成了才记采纳（含路径 / sha256 / 条目号）；Wiki 建议仍由主会话提交为待审。分派器只把候选条数记进任务行，追赶摘要列为 `candidates` 等你定；`subagent` 的 `playbook` 点名自带 bot 的方案 |
| `src/plugins/agent-slot-capabilities.ts` | `agentSlotCapabilityHandlers` | Read-effect native subagent slot acquisition/release, caller-bound leases and invocation settlement cleanup. |
| `src/discovery/` | `DiscoveryService`、`ContainerKernelRunner` | B5d–B5f 的项目作用域宿主适配：Docker/Podman 无网络、只写 `runs/` 的内核会话，Inquiry 记录，独立批评、多路径稳健性、基线和评测持久化；无容器运行时 fail-closed |
| `src/session-engine/antigravity/{oauth,transport,request,response,provider,catalog}.ts` | `createAntigravityProvider`、PKCE OAuth、Cloud Code Assist SSE | Google Antigravity 原生 provider：浏览器 OAuth + loopback/manual 回调、项目发现/开通、动态模型目录和 Gemini 请求/响应适配；凭证只经 Pi runtime 管理 |
| `src/services/compute-{data-design,preflight,experience}.ts` | B7 registry/gate、`createComputeExperienceRecorder` | 数据集版本、公共数据回执、RO-Crate、设计/混杂检查在提交前阻断并生成 proposal questions；终态 compute 事件可写入知识 experience store，保留 observed/verified 边界 |
| `src/services/execution-route.ts` | `routeRnaseqIntent`、`preflightRnaseqExecution`、`RnaseqExecutionService` | 将受支持的 bulk RNA-seq 自然语言意图绑定到固定 `nf-core/rnaseq` spec；在调用注入的 ComputeService 前完成纯 preflight，并提供离线 fixture 回执 |
| `src/capabilities/research-skill-router.ts` + `research-skill-topics.ts` | `detectResearchIntent`、`selectResearchSkills`、`orderedCapabilitySkills`、`ResearchTopic` | 研究技能路由：router 放意图检测与技能选择函数，topics 放静态表（`TOPICS` 正则、`STAGE_PRIORITY`、`ACADEMIC`、`TOPIC_SKILLS`、`STOP_WORDS`）；P5 科学路由 provider 将替换 topics 一处 |
| `src/services/research-resource.ts` + `research-resource-options.ts` + `research-capture-policy.ts` | `ResearchResourceService`、`createUnavailableResearchConnectorRegistry`、`emptyCaptureLedger`、`emptyResearchConnectorSettings` | 研究采集与连接器检索宿主缝：resource 放服务类并再导出原公开名；options 放选项/注册表端口类型与空默认值；capture-policy 放采集路径越界校验、格式判定、捕获 ID/哈希与审批快照辅助函数；P3 owner 切换时整体迁出 |
| `src/session-service.ts` | `SessionService` | **会话实现**：create/open/close/delete/prompt（followUp 排队，preflight 回执见 `use-composer-send`）/abort/fork/recall/compact/stats/listModels（附 `thinkingLevels`/`imageInput`）/事件与权限·信任分发。host 通过 `BackendServices.sessions` 端口接入 |
| `src/json-store.ts` | `JsonStore`、`JsonStoreCorruptedError` | 统一 JSON 持久化：tmp+rename 原子写；read 损坏回退默认、update 损坏抛 CorruptedError 拒写；async 版 per-path 队列串行化，writeChecked 将能力授权/CAS/回读纳入同队列；sync 变体热路径用；缓存/normalize 不进本层 |
| `src/slash-commands.ts` | `BUILTIN_SLASH_COMMANDS` | 内置静态表（compact/name/export/settings）+ 模板/skill/扩展命令映射（纯函数） |
| `src/log.ts` | `createLogger`、`initLogging` | 结构化日志：按天落盘 `main-<本地日期>.log`（`PI_LOG_LEVEL`/`PI_LOG_DIR`） |
| `src/services/webdav-transport.ts` | `WebDavTransport`、`KnowledgeWebDavError` | Shared host Basic/Digest HTTP/XML transport for knowledge cloud operations and research reversible writes; `knowledge/webdav.ts` re-exports the same error class. |
| `src/services/installed-package-scan.ts` | `scanInstalledPackages`、`moduleNodeModulesRoots`、`managedAgentPackageRoot`、`packagedResourceRoots`、`readPackageManifest`、`declaresWorker` | 从安装根扫描已安装包：读各包自己的 `package.json` / `plugin.manifest.json`（UI pack 读 `ui/plugin.json`），**不按名字点名任何包**；根的顺序决定谁遮蔽谁（打包态 Resources 里的只读内置优先，其次宿主模块链，最后 Pi 托管安装根）。`declaresWorker` 依据 manifest 的 `entrypoints.worker` 判断该包是否自带独立 worker 进程 |
| `src/services/host-plugin-packages.ts` | `deriveHostPluginPackages`、`attributeWorkerLifecycles` | 只由扫描结果派生插件页行：安装根里每个第一方 `@gyoungwe/*` 包（除 `plugin-api`，按名排序）一行，版本、描述与能力/工具/权限都读该包自身，`host` 由 manifest 的 `entrypoints.ui`/`desktopRuntime` 推导为 `desktop`，否则 `pi`；无 manifest 的包标 `source: "unknown"`；未安装的包不列出（由 Release 目录提供安装入口）；worker 生命周期按事件里的 worker 路径归属到拥有该路径的包，路径不可归属时只在唯一声明 worker 的包上回退 |
| `src/session/messages.ts` | `toSessionMessages`、`resolveRecallEntryId`、`resolveForkEntryId`、`block*` | pi 消息 → SessionMessage 解析（纯函数，可独立单测）：toolResult 回填、show_image/subagent 提取、edit `details.patch` → `SessionToolCall.diff`、entryId 配对（user·assistant 分表防同 ms 碰撞）；fork/recall 目标解析 |
| `src/session/traces.ts` + `trace.ts` | `SessionTraces`、`TraceRecorder` | trace 生命周期 / 批量落盘（500ms/128 条 flush；单事件 >512KB 截断标记、按字节轮转——加固背景见 PITFALLS 0.4.6） |
| `src/session/event-slim.ts` | `slimMessageUpdate`、`slimBulkyEvent` | 事件瘦身（emitEvent 单点）：剥流式 delta 携带的全量快照、剥 image base64/截断超长 text；details 与终态消息不动（事故背景见 PITFALLS） |
| `src/session/stream-guard.ts` | `StreamGuard` | 流式熔断（emitEvent 单点）：连续空白 >8KB 或单消息 >2MB → abort + 丢弃后续增量；双路径清理防 Map 泄漏 |
| `src/session/rates.ts` | `EventRateTracker` | 每会话事件速率统计（60s 滑窗），心跳/崩溃快照数据源；prune 防泄漏 |
| `src/session/naming.ts` | `autoNameSession` | 首条用户消息 message_start 即取首行做标题（skill 命令先还原 `/skill:name` 投影，有测试） |
| `src/session/ui-context.ts` | `makeUiContext` | `ExtensionUIContext` 以 SDK `rpc` 模式桥接基础询问、通知与瞬时 keyed 状态栏；终端专属成员明确拒绝、setTheme 返回失败；对话倒计时未支持时明确拒绝、signal 经门控单请求取消；**theme 必须是真实 `Theme` 类实例**（假对象会让 pi-mcp-adapter 等扩展 `theme.fg()` 抛错、MCP 服务器全连不上）；SDK 接口变化时在此补新成员；[真实 SDK / MCP 状态证据](pluginization/native-plugin-terminal-ui-evidence.md) |
| `src/session/extension-errors.ts` | `createSessionExtensionDiagnostics` | 主/子会话持续记录 SDK hook 错误到日志与 traces，随关闭解除监听；不依赖知识插件通知 |
| `src/permissions/gate.ts` | `PermissionGate` | 权限确认队列：allow/deny/allowAlways/allowDir + kind/suggestDir 元数据；signal 单请求取消并经既有审批回执撤卡，respond 前供 SessionService 持久化 |
| `src/permissions/index.ts`（+ bash-chain/pattern/config/tmp-zone） | `evaluateBashCommand` 等 | 逐工具权限规则引擎：allow/ask/deny × 通配模式；bash 命令链取最严段；自保护（permissions/workspaces/auth/trust 四文件）；tmp-zone = 临时区判定 + rm 豁免（纯函数）。已知天花板：xargs/find -exec/python -c 不覆盖 |
| `src/permissions/settings.ts`（+ config.ts 的 `parseConfig`/`serializeConfig`/`validateConfig`） | `readPermissionSettings`、`writePermissionSettings`、`resetPermissionSettings`、`probePermission`、`readPermissionAuditTail` | 设置 → 权限 面板后端：快照（路径/原文/默认合并视图/mtime）、整表校验（动作枚举 / 纯数字键 / 自保护四模式存在、非 allow 且未被其后 allow 覆盖）、mtime 冲突检查 + tmp+rename 原子写（留 `.bak`，`enabled` 保留文件原值）、规则试算（同一求值链，只跑规则不模拟边界）。写后 `createPermissionConfigLoader` 下一次 tool_call 重读 = 保存即生效 |
| `src/permissions/irreversible.ts` | `irreversibleCommand`、`irreversibleMessage` | 不可逆命令固定清单（T674，纯函数）：删目录 / 丢弃改动 / 强推 / 集群提交与取消 / 远程删除（含 `ssh host '…'`、对象存储、`kubectl delete`）；复用 bash-chain 切段，只补段内取命令名（去 `VAR=`/sudo/env/xargs 前缀、绝对路径、`sh -c`、`find -exec`） |
| `src/permissions/extension.ts` | `makePermissionGateExtension` | 权限门控内置扩展（tool_call 钩子 + 确认通道 + 会话权限模式分支）。求值链：① deny 直接 block →（非 fullAccess 时固定清单命中即 ask，压过临时区豁免与项目记忆；标题为整条命令，「总是允许」只在本会话放行这一条、不落盘；子会话按父会话模式 `irreversibleMode`）→ ② 临时区 → ③ 多根边界（projectRoot ∪ workspaces roots）读写分离（读默认放行/写默认确认）→ ④ 项目记忆 allowed[] → ⑤ ask；`getMode` 每次调用实时读，fullAccess 档下 ①⑤ 降级为审计 + 放行（spec permission-mode） |
| `src/permissions/audit.ts` | `PermissionAuditLog`、`permissionAuditPath` | fullAccess 高危审计：JSONL 追加写 `~/.pi/agent/permission-audit.jsonl`（含 sessionId/boundary），超 1MB 截头保尾；写失败不阻塞工具调用 |
| `src/project/trust.ts` | `TrustGate`、`resolveProjectTrust` | 信任决策链：无资源→信任 → trust.json → defaultProjectTrust → 两选项弹窗（信任/不信任均落盘）；同 cwd 在途询问去重 |
| `src/project/trust-loader.ts` | `ProjectResourceLoader` | 两阶段资源加载：先用户级（projectTrusted:false）→ 信任决策 → 按结果重载 |
| `src/project/workspace-store.ts` | `loadWorkspaces`、`addWorkspaceRoot`、`addAllowedPattern` 等 | `~/.pi/agent/workspaces.json`：per-project `roots[]`（「允许此目录」写入，多根边界）+ `allowed[]`（allowAlways 模式键，LRU 200） |
| `src/project/files.ts` | — | @ 补全的文件列表（walk 排除 node_modules/.git/dist 等，5000 上限 30s TTL） |
| `src/project/project-memory.ts` | `writeMemory`、`forgetMemory`、`listMemories`、`memoryIndexPrompt` | 项目记忆：`<cwd>/.pi/memory/` 下一条一个带类型的 Markdown 文件 + `MEMORY.md` 索引（原子改名写入）；系统提示只注入索引（`trust-loader.ts`），设置页“提升为记忆”经 `memory/promote.ts` 写入 |
| `src/tools/webfetch/` | `makeWebFetchTool` | 内置 webfetch 三模块：`ip-guard.ts`（SSRF 防护，独立成文件便于审计）/ `html-to-text.ts` / `tool.ts`（抓取循环+截断+github blob 重写） |
| `src/tools/show-image.ts` | `makeShowImageTool` | 内置 show_image：`paths` 数组 1-9 张/次；图片只走 `details`（模型不可见、jsonl 自动持久化），`content` 只回一句文本；路径规整 ~ 展开 + unicode 空格归一 |
| `src/tools/status.ts` | `makeStatusTool` | 宿主自带 set_status：只回 `details`（`uiOnly`），transcript reducer 与子代理进度按工具名读取；主会话与子代理都注册 |
| `src/tools/deliver-files.ts` | `makeDeliverFilesTool`、`deliverFilesParams` | 宿主自带 deliver_files：只核对文件存在并回传元数据（不读内容），UI 据此渲染交付卡；路径解析复用 `resolveShowImagePath` |
| `src/tools/memory-save.ts` | `makeMemorySaveTool` | 宿主自带 memory_save：只写 feedback/user 两类、只在受信任项目可用，可用 `forget` 撤销 |
| `src/tools/todo.ts` + `todo-reminder.ts` | `makeTodoTool`、`makeTodoReminderExtension` | todo 工具（全量替换协议，`details.todos` 供 UI）+ 恢复扩展（context 钩子注入 `customType:"todo-reminder"`——用 context 而非 before_agent_start：overflow willRetry 同 run 重试也覆盖） |
| `src/tools/subagent/` | `makeSubagentTool`、`runSubagent`、`applySubagentMutex`、`discoverAgents`、`SubagentPanelService`（panel.ts） | 内置进程内 subagent：single `{agent,task}` + parallel `{tasks[]}` cap 8/并发 4；子代理 = 共享 modelRuntime 的隔离 `AgentSession`（资源最小化 + 权限桥父 gate，完成等 `agent_settled`）；会话文件落 `sessions-subagents/`（打开即只读）；**参数 schema 必须拍平单 object**（DeepSeek 对顶层无 `type:"object"` 直接 400，严禁顶层 Union/Intersect）；互斥 = 同名覆盖 + `subagent_*` 家族停用（发 `subagent_mutex` 事件）；runner 转发子会话原生事件（检视页实时收流）；agent 定义：内置 scout → user `~/.pi/agent/agents/` → project `.pi/agents/`（仅 trusted）；`panel.ts` = 面板派发登记表（同 runner：排队 / 归因 / followUp 结果入会话 / 中止），见 [subagents-panel.md](subagents-panel.md) |
| `src/tools/context-evaporation/` | `makeEvapExtension`、`readContextManagerMode`、`writeContextManagerMode` | 内置上下文蒸发扩展（**默认开启**，二态蒸发/off）：context 钩子把到龄工具输出按四级水位线蒸发为 stub（零 LLM、决策单调持久化保 KV cache）；核心三文件（types/estimate/evaporate）零 SDK/零仓库 import（replay `--core` 同构验证）；二态配置单 key 单一写者（写侧顺带清遗留键）；调参走 `scripts/replay-evaporation.mts`；批次观测 = log + trace_custom 行 |
| `src/session-engine/harness/{context,branch}.ts` | `makeHarnessContextExtension`、`checkpointFromBranch` | 回答模式（shared `harness.ts` 的 `resolveAnswerMode` / `QUICK_ANSWER_CONTRACT` / `ACADEMIC_ANSWER_CONTRACT`：auto 按问题判断，`/answer-mode quick|academic|auto` 手动切换并随会话分支持久化；固定问题集与离线评分 `scripts/academic-eval/`）；学术回答末尾「可能被忽略的点」规则 `OVERLOOKED_POINTS_RULE`；`/发现`（别名 `/discover`）命令在 extensions `obsidian-workbench.ts` 注册，提示词 `extensions/src/internal/discovery-prompt.ts`（发散 → 新颖性/依据/可检验性自我质疑 + 独立批评子智能体 → 最多 3 条 → ask_user 选择后以 `idea` 类型沉淀）；`@drone/discovery` 已退役，内核/多路径领域实现由 `@gyoungwe/pi-discovery` 拥有；OpenScience 式上下文合同与 bounded checkpoint：before_agent_start 注入模型族/科学/回复规则和每轮姿态，context 在会话开始、compact、分支切换和状态变化后投影真实 SDK 的 custom_message/custom entry；`drone-harness-checkpoint-v1` 只进模型上下文，不是证据或授权来源；合同/检查点观测写入 trace_custom |
| `src/session-engine/harness/{recall,guards,delivery}.ts` | `makeHarnessRecallTool`、`makeHarnessGuardExtension`、`makeHarnessDeliveryExtension` | 受控历史导航、重复失败重定向和交付物/预算观察。recall 只返回有界来源片段并过滤私有状态；guard 三次同签名失败给一次换方法提示，第二次阻断当前回合；delivery 复用 task acceptance，只观察并记录，不接管既有授权续跑 |
| `src/tools/bio/` | `makeBioEnvironmentTool`、`makeBioDatabaseTool`、`makeBioExtension`、`probeLocal`、`remoteProbeScript` | 生信执行：`databases.ts` = `bio_db` 只读公共库检索（NCBI E-utilities/GEO、UniProtKB、Ensembl 含 release、ENA/SRA run 含 FASTQ URL+MD5；固定官方端点、NCBI 串行限速、输出附检索 URL）；`environment.ts` 探测工具版本 / conda 环境 / 容器 / CPU·内存·磁盘（本地 Node 直探免审批；远程同清单转 POSIX sh 经 SSH，需审批）；`tool.ts` = `bio_environment` 工具；`extension.ts` = `/run-on local\|<host>\|auto`（customType `drone-run-on-v1` 随分支持久化）+ 每轮注入执行位置规则 + 拦截 read 整读 >4 MiB 的 FASTQ/BAM/VCF/FASTA/GFF/h5ad（回预览命令） |
| `src/tools/channel-watch/` | `makeChannelWatchExtension` | 内置跨会话频道协作扩展（默认开）：订阅 `.local/agent-work/channel/<topic>/`，**消息 = 意图：写文件 ≠ 通知，channel_post 工具才唤醒**；原生提示与 5 秒轮询共用快照，补齐目录级/漏事件并逐文件防抖；防环三层（自写窗口 + hash 去重 + 乒乓上限暂停）；`closed:true` 终态退订；分模块 config/init/guard/watcher/subscriptions/post/tools/extension；配套 skill channel-pickup/design-handoff |
| `src/settings/settings.ts` | `SettingsService` | provider/模型/凭证读写（key 走环境变量引用，绝不落明文）。listProviders 默认本地 refresh（`allowNetwork:false`），显式 forceNetwork 才联网；custom provider 增改走 `buildCustomEntry`（未设字段不落盘）；模型列表留空 = 覆写 baseUrl 共享官方列表；`setProviderBaseUrl` = 内置 provider 端点覆写专用；移除凭证走 `runtime.logout()`（直接删文件残留内存态）；`apiKeyLogin` 标记 = 内置 provider 有交互式 api_key 登录（UI 显示「登录」入口） |
| `src/settings/model-prefs.ts` | `ModelPrefsService` | `model-prefs.json`：隐藏模型 + 停用 provider + per-agent 子代理模型；`listModels()` 唯一出口过滤 |
| `src/settings/login.ts` | `LoginService` | provider 交互登录桥接：AuthInteraction → IPC 事件（prompt 挂起等 renderer 应答；浏览器先到则拒挂起 prompt）。支持 OAuth + api_key 交互登录（如 Google Vertex）；`filterAuthSelectOptions` 对 google-vertex 剔除必败的 api-key 选项（Vertex 不接受 API key，见 PITFALLS） |
| `src/services/packages.ts` | `PackageService` | 可选依赖 `isBuiltinPackage(name)` 由组合根声明只读内置包（与空的 `DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES` 并用），命中即 `builtin` 拒绝安装/更新/回滚/卸载；`package-replacement.ts` 切换版本，`package-identity.ts` 校验包目录与内容，`package-lifecycle.ts` 写入会话 trace。`session-package-sources.ts` 保留打开会话的已加载文件，`session-package-versions.ts` 通过 `getLoadedResources` 投影当前与下一会话版本。 |
| `src/services/decision-fanout.ts` | `DecisionFanout` | agent 决策记录分发：补全项目后交给 inquiry 日志；处理器异常不打断会话 |
| `src/services/p5-background-jobs-service.ts` | `BackgroundJobsServicePort`、`createBackgroundJobsService`、`localDayKey` | Composes settings and the local-day spend ledger for each canonical workspace. |
| `src/resource-briefs/` | `createHostResourceBriefs`、`ResourceBriefServicePort` | `<agentDir>/drone-resource-briefs.json`（JsonStore，结构校验，损坏报错不覆盖，写后回读）；`brief-text.ts` 提示词、输出校验（一行中文、≤40 汉字）与过期摘要；模型只走 `session-engine/summary-model.ts` 的 `summaryCompleter`（与记忆摘要同一轻量摘要模型）。 |
| `src/services/approvals.ts` | `ApprovalService` | per-session `PermissionGate` 注册、待决请求快照、请求/裁决广播和 allowRun 队列裁决；通过 `BackendServices.approvals` 暴露（`SessionService` 组合持有并保留会话审批委托） |
| `src/services/permissions.ts` | `PermissionSettingsService` | `permissions.json` 快照、原子保存、恢复默认、规则试算与审计尾部；通过 `BackendServices.permissions` 暴露（由组合根直接装配） |
| `src/services/session-permissions.ts` | `SessionPermissionService` | 活跃会话的内存权限模式（default/fullAccess）；关闭会话或重启即归零；通过 `BackendServices.sessionPermissions` 暴露 |
| `src/services/session-lifecycle.ts` | `SessionLifecycleService` | 会话发现与关闭协调（registry/SDK dispose 顺序和清理 hook）；创建/打开仍由 `SessionService` 装配项目资源与扩展；通过 `BackendServices.lifecycle` 暴露 |
| `src/services/session-host.ts` + `session-composition.ts` | `SessionHost`、`initializeSessionComposition` | 会话组合根的显式端口类型与装配顺序；把 runtime、权限、MCP、知识、模型、消息、资源和扩展依赖绑定到同一个宿主边界 |
| `src/services/session-api.ts` + `session-api-settings.ts` + `session-api-diagnostics.ts` | `SessionServiceApi`、`SessionSettingsApi` | 兼容 API 的薄委托层：会话/模型/设置/权限/诊断调用转发到专责服务，避免把业务实现重新集中到门面 |
| `src/services/session-{construction,control,events,messages,models,resources,settings-boundary,extensions}.ts` | 会话专责服务 | 分别承载 create/open、prompt/abort/fork、事件管线、消息映射、模型偏好、资源/MCP、权限设置边界和扩展构造；单文件保持在 400 行以内 |
| `src/services/project-trust.ts` | `ProjectTrustService` | 组合项目 `trust.json` 存储与交互式 `TrustGate` 生命周期；通过 `BackendServices.projectTrust` 暴露，`SessionService` 的资源加载与 `respondTrust` 继续委托 |
| `src/services/institutional.ts` | `InstitutionalService` | 机构访问配置、登录窗口、URL 安全打开、会话清理与访问测试；通过 `BackendServices.institutional` 暴露 |
| `src/services/subagents.ts` | `SubagentService` | 子代理面板发现、派发、中止与运行记录；通过 `BackendServices.subagents` 暴露 |
| `src/services/compute-adapter.ts` | `ComputeHostAdapter`、`ComputeServiceAdapter`、`createComputeServiceAdapter` | B2 远程计算 host-facing adapter；默认投影 B1 的持久化主机、作业、日志和健康状态，runner/终端缺失时明确 unavailable，并在远端副作用前执行授权 |
| `src/services/compute-cleanup.ts` / `src/services/compute-reconcile.ts` / `src/services/compute-job-state.ts` / `src/services/compute-artifact-checks.ts` / `src/services/compute-inflight.ts` | `cancelComputeJob` / `reconcileComputeJob` / 作业状态辅助函数 / `validateArtifactManifest`、`verifyArtifactChecksums`、`artifactSha256` / `createComputeInflight` | `src/services/compute.ts` 的 `ComputeService` 委托取消、单作业状态同步及产物清单验证；作业状态分类和合并规则独立维护，产物检查涵盖路径、预期文件、大小和 SHA-256；提交和收集合并调用方与服务关闭信号，关闭时等待在途操作结束 |
| `src/mcp/service.ts` | `McpService` | MCP 配置、状态读取和重载边界；通过 `BackendServices.mcp` 暴露 |
| `src/packages/admin.ts` | `PackageAdmin`（兼容别名） | 旧包管理入口的兼容 re-export；新代码使用 `services/packages.ts` |
| `src/packages/release-compatibility.ts` | `archiveManifests`、`hostIncompatibility`、`incompatibilityMessage` | 读 Release 包内 `package.json`/`plugin.manifest.json`；先比 `@gyoungwe/plugin-api` 依赖版本（同主版本、次版本不高于 backend `package.json` 所依赖的版本，读不出即不兼容），再用 plugin-api `negotiateCapabilities` 按 `drone.pluginApi`、`pi.minHostVersion`（对内置 Pi 版本）、`hosts` 判断本宿主能否运行；不兼容时给出需升级的可读原因 |
| `src/packages/catalog.ts` | `fetchPackageCatalog` | pi.dev 目录抓取：无 JSON API，解析 SSR HTML 的 `<article data-package-card>` |

**可观测性**：每会话事件 trace + 关键操作日志（create/open/close/prompt/abort/compact）；main 进程还监听 renderer 崩溃/unresponsive/console。排查 UI 状态问题：`npx tsx scripts/replay-trace.mts --last` 确定性复现。

**何时改这里**：权限逻辑、项目信任、自动命名、uiContext 桥接、provider 设置、会话管理。

## packages/desktop — Electron 应用

### main/

| 文件 | 职责 |
|---|---|
| `src/main/index.ts` | app 生命周期 + 装配：initLogging / `pi-bg://` 协议 / renderer 崩溃钩子 / `createBackend()` 组合根 / `new UiPluginManager()` / registerIpc / updater / 建窗。**首三行必须 import `./pi-package-dir` + `./dev-agent-dir` + `./fix-path`**；render-process-gone 自动 reload（30s 内 ≥3 次停手弹窗，崩溃时输出 incident snapshot）；before-quit 逐项 dispose |
| `src/main/console-dedup.ts` | renderer console 错误签名去重（首条全量/重复计数/阈值与周期汇总），纯函数可单测 |
| `src/main/fix-path.ts` | GUI 启动 PATH 修复：Finder/Dock 启动 PATH 无 Homebrew，spawn npm 会 ENOENT；同步追加常见 bin 目录 + 异步 `$SHELL -ilc` 合并（须在 spawn 任何子进程前 import） |
| `src/main/pi-package-dir.ts` | 打包态 `PI_PACKAGE_DIR = resources/pi-package`（SDK `getPackageDir()` 最优先读它，不缓存）：pi 官方 docs/examples 经 extraResources 装入 |
| `src/main/preset-installer.ts` | `D-P6-1=A` 随包可卸载预设首启安装器：打包态读 `resources/bundled-preset/preset.json`，开发态只认 `DRONE_BUNDLED_PRESET_DIR`，缺失即静默 no-op。全部归档先在内存校验（纯文件名、`O_NOFOLLOW`、SHA-256、tar 校验和/体积、拒绝 `..`/绝对路径/链接与 pax、`package.json` 身份）再写入；包与自带 `plugin.manifest.json` 或 `bundleDependencies` 子包平铺装到 `<agentDir>/npm/node_modules`，不覆盖用户同名包，按 `PackageAdmin` 格式登记 `settings.json` 与 `npm/package.json`。`<userData>/preset-install.json` 记录过的 presetId 永不重装（卸载与升级后均不复活）；`index.ts` 在插件发现前调用，失败只记日志 |
| `src/main/mcp-runtime.ts` | `resolveBundledMcpRuntime`：直接从 `pi-packages/node_modules/pi-mcp-adapter/package.json` 解析 MCP 运行时扩展入口（固定期望版本 `BUNDLED_MCP_RUNTIME`，与 `pi-packages/package.json` 由测试对齐；拒绝 `..`），缺失/版本不符只告警 |
| `src/main/dev-agent-dir.ts` | dev/预览态数据隔离：userData 重定向 `*-dev` 后缀 + `PI_CODING_AGENT_DIR = ~/.pi/agent-dev` + 五配置一次性种子拷贝（正式目录零写入） |
| `src/main/daily.ts` | 日常空间工作台目录（`~/.drone/daily`，全部日常会话的固定 cwd）+ 懒创建；信任链无资源自动信任不弹窗；dev/正式共享工作区（会话列表按 agent dir 天然隔离） |
| `src/main/ipc/index.ts` | `registerIpc` 组合入口 + backend 事件/updater 状态转发 + UI 插件热重载 watcher 启动。**新增 handler 改对应域文件，不在 index.ts 堆** |
| `src/main/ipc/background-jobs.ts` | Binds `BackgroundJobsContract` to `BackendServices.backgroundJobs`. |
| `src/main/ipc/resource-briefs.ts` | Binds `ResourceBriefsContract` to `createHostResourceBriefs`（`sessionEngine.getModelRuntime` + `models.getSummaryModel`）. |
| `src/main/ipc/packages.ts` | `PackagesContract` 经 `bindContract` 校验包操作及回执。更新使用调用窗口的身份执行包级切换，`UiPluginsContract` 的配置事件转发脱敏回执。 |
| `src/main/ipc/{sessions,settings,permissions,packages,knowledge,compute,decisions,app,ui-plugins,institutional,subagents}.ts` | 各域 handler（全部薄委托 backend；compute 通过 `ComputeContract` 做参数/结果边界校验并转发健康/作业/终端事件；decisions 通过 `DecisionsContract` 提供项目决策列表/撤销/人工确认；knowledge 经 `PluginRoutesContract` 按路由组 + 操作名白名单（`knowledge-routes.ts`）分发并做主帧校验；ui-plugins 域 handler async await 落盘后才返回；permissions 域 = 设置 → 权限 面板 load/save/reset/probe/auditTail + `openLocation` 用 shell 定位文件） |
| `src/main/tabs.ts` / `ui-state.ts` | tabs.json / ui-state.json 读写（JsonStore 原子写；ui-state 补丁式合并 + normalize 补缺省） |
| `src/main/background.ts` | 背景图选图（dialog → 拷贝 `userData/backgrounds/` 并清理旧图） |
| `src/main/window.ts` | BrowserWindow：sandbox + preload；启动底色跟随主题防白闪（已解析主题经 `?theme=` query 传 renderer）；窗口框架按平台分流（mac hiddenInset / Win frameless+titleBarOverlay / Linux 原生）；导出 `resolveTheme`/`applyChromeTheme` |
| `src/main/ui-plugins/config.ts` | `ui-plugins.json` 读写（normalize 白名单；assignments 指向失效插件保留） |
| `src/main/ui-plugins/build.ts` | 插件 esbuild 构建器：`loadEsbuild` 懒加载 + `ESBUILD_BINARY_PATH` 指向 asar.unpacked 真实二进制（打包态坑，升级 esbuild 前重评）；react 系四个 specifier 重写到 `window.DroneUI` shim（**与 renderer host-api.ts、resources/drone-ui.d.ts 逐名一致**）；图片/音频资产 dataurl 内联（CSP img-src / media-src 均放行 data:）；`newestMtime` 判断源码是否比产物新 |
| `src/main/ui-plugins/manager.ts` | UiPluginManager：scanAll（manifest 校验 + 单插件 try 不阻断启动）/ ensureBuilt / fs.watch 300ms 防抖热重载 / filterContributions（校验 region/anchor）/ 包策略批准门槛（`runtimeSource`、`pendingPolicyApprovals`、`recordPolicyDecision`） |
| `src/main/ui-plugins/managed-roots.ts` | 用户 npm 根与只读内置根的发现及同名诊断；合并项目扫描结果，保留未变更的运行时来源身份 |
| `src/main/ui-plugins/plugin-manifest.ts` | UI 插件 `plugin.json` 读取与校验（name/droneUi/main/slots/contributions）；`invalidPluginInfo` 合成不参与加载的条目 |
| `src/main/ui-plugins/plugin-dirs.ts` | 插件目录与随包种子：用户插件目录、managed npm 根、seedBuiltinPlugins（resources builtin/ → 用户目录，版本戳幂等）、seedDocs（SPEC.md + symlink `~/.drone/ui-plugins`） |
| `src/main/ui-plugins/installed-package-graph.ts` | 从 managed npm prefix 的明确安装根沿 Pi 资源引用解析声明依赖（含 npm 提升）；不递归普通库依赖。manager 诊断重复来源、版本或 UI 名冲突，发现不授予信任 |
| `src/main/git.ts` | git 分支查询/切换三通道 |
| `src/main/update-policy.ts` / `updater.ts` | 更新决策纯函数（不 import electron 可单测）/ electron-updater 封装：发现新版只提示，点击才下载，下载完点「重启」安装；mac adhoc = manual 模式跳 release 页；定时静默检查只查不下载；autoUpdater 用 createRequire 取（CJS 导出） |

### preload/

`src/preload/index.ts` — contextBridge 暴露 `window.pi`（`PiApi` 实现，含同步 `platform`）。必须保持 CJS（见硬约束）。

### renderer/（React 19 + Tailwind 4 + Zustand）

| 文件/目录 | 职责 |
|---|---|
| `main.tsx` / `App.tsx` | 入口 / 视图切换（chat/projects）+ 事件桥：onEvent → `EventConflator` rAF 合流 → transcript store（桥在 `hooks/use-session-event-bridge.ts`）。订阅纪律：App 只订阅原始值（子树无 memo，订阅 transcript 对象会随每条流式 delta 全级联） |
| `bootstrap-theme.ts` | 首帧前写 `data-theme`（读 `?theme=` query，防开屏闪色） |
| `lib/shiki-highlighter.ts` | 唯一的语法高亮入口：共享单个 Shiki highlighter 实例（`createHighlighter` 懒初始化），按需 `loadLanguage`；`CHAT_THEME`（vitesse-light/dark，聊天代码块）+ `RESOURCE_THEME`（github-light/dark，资源预览）；`highlightCode` 未知语言/加载失败返回 null，调用方回退等宽纯文本 |
| `vendor/stream-monaco-stub.ts` | `stream-monaco` 的构建期空替身（见 PITFALLS「optional peer 也会进产物」）。electron.vite.config.ts 用 `resolve.alias` 指向它，让 monaco 不进产物；运行时语义 = 「该可选依赖缺失」，markstream 自己 try/catch 兜底 |
| `splash-dom.ts` / `splash.ts` / `styles/splash.css` | 开屏动画三件：DOM/粒子参数（`DOT_COUNT`）→ 时长与单次标记（sessionStorage）→ 全部样式与收场编排（改视觉只动这三个文件） |
| `api.ts` | `getPi()`：window.pi 类型化访问 |
| `lib/knowledge-artifacts.ts` / `lib/knowledge-error.ts` | 宿主通用产物面板的知识回执投影与错误通知；完整知识阅读、流程卡和产品页面在外部 UI 包 |
| `lib/thinking.ts` | `THINKING_LEVELS` 档位表 + `clampThinkingLevel` 就近向上收敛（语义对齐 SDK） |
| `lib/daily.ts` | 日常空间目录 renderer 缓存：`initDailyDir`（App 启动调一次，幂等）+ `isDailyCwd` 同步判定 + `setDailyDirForTest`；各处共享，不散落路径字符串 |
| `stores/sessions.ts` | 会话列表/当前会话/cwd/模型/权限模式（`permissionModes` map，缺 key = default；draft 态纯 renderer，转正 ensureSession 应用到后端）。draft 会话（`draft:` 前缀，空 tab 重启消失；发首条消息 `ensureSession` 用 draft cwd 原地转正）；信任前置 ensureProjectTrust（trustVersion 触发重拉）；打开/fork/撤回/restoreTabs 统一 `loadSessionBundle` 四件套（history→queue→todos→permissionMode 对齐后端）；拖拽排序 `reorderSessions` 落 tabs.json |
| `stores/knowledge.ts` | 宿主知识上下文、流程回执、审核队列与刷新 revision；由 `components/knowledge/KnowledgeUiRoot.tsx` 事件桥持续更新，插件通过公开 store bindings 读取，停用插件不会停止事件接收 |
| `stores/transcript.ts` | re-export shared reducer + per-session 字段（agentActive/unseenCompletion/todos）；reducer 细节见 shared `src/transcript/` |
| `stores/event-conflator.ts` | 流式事件合流：纯追加型 delta 按会话/类型拼接 + rAF 每帧最多一次 flush，其余事件边界透传保序（可注入调度器，有测试） |
| `stores/drafts.ts` | 草稿（文本/图片/slash 胶囊/@ 引用 attachments/选中引用 quotes）按会话持久 + `COMPOSER_FOCUS_EVENT`（撤回回填后聚焦输入框） |
| `stores/permissions.ts` | 设置 → 权限 面板状态：磁盘快照 + 数组化草稿（`components/settings/permissions-model.ts`）+ 保存 / 冲突（mtime）/ 后端校验问题 / 审计尾部；`selectPermissionDirty` 结构比较脏检查 |
| `stores/settings.ts` / `catalog.ts` / `provider-login.ts` | 设置域（providers + 上下文管理/channel-watch 开关，乐观更新回滚；permissionGateOff = 手改 permissions.json 卸载门控的逃生舱态只读感知）/ 社区包目录（300ms 防抖 + seq 防陈旧）/ OAuth 登录状态机（**取消时机 = LoginDialog 卸载 cleanup**；先订阅事件再 invoke） |
| `stores/projects.ts` / `theme.ts` / `ui.ts` / `compute.ts` / `ui-preferences.ts` / `update.ts` / `ui-plugins.ts` / `toasts.ts` | 项目页（手动添加的按时间倒排）/ 主题与背景（init 在 render 前 await 防闪烁）/ 右侧任务、过程（含变更）、产物与按需出现的子智能体、计算页签与主机、作业、日志、终端、引导状态 / 会话轨道 + 中央动画开关（持久化 ui-state）/ 更新态 / UI 插件面板 / 全局 Toast（顶栏右侧，非阻塞自动消失） |
| `hooks/` | `use-context-usage`（上下文用量，事件驱动刷新）/ `use-language` / `use-session-state`（useSessionReadOnly/useSessionBusy 收敛）/ `use-session-event-bridge`（App 事件桥装配层专用） |
| `plugins/` | UI 插件运行时：`slots.ts`（槽位名+props 契约单一来源）/ `registry.ts`（zustand：overrides + contributions 堆叠 + headless activate/cleanups + 崩溃计数/loadNonces）/ `Slot.tsx`（总开关门控 + PluginBoundary 包裹）/ `RegionHost.tsx`（区域挂载点，容器语义）/ `PluginBoundary.tsx`（class 错误边界，崩溃回退）/ `host-api.ts`（`window.DroneUI` 挂载，main.tsx render 前 import）/ `knowledge-api.ts`（`KnowledgeUiPort` 三个中性通道适配：`knowledge`/`daily`/`zotero`，操作名由宿主路由表裁决，保留宿主授权和持久化边界）/ `loader.ts`（initUiPlugins/reloadAll/computeAssignedSlots）/ `ArtifactContributions.tsx`（P5 产物贡献挂载：先渲染宿主默认，再逐个追加 `panel.artifact.contribution` 贡献，PluginBoundary 隔离崩溃）/ `state-api.ts`（`stores.createPluginStore`：用宿主 Zustand 创建插件自有 store） |
| `i18n/` | 宿主 zh/en 字典 + `useT()`（宿主文案同步双字典；迁出知识 UI 的双语文案在插件 `ui/knowledge/{copy,zotero-copy}.ts`） |
| `i18n/sections/` | Large host dictionary sections in matching `<section>.zh.ts` / `<section>.en.ts` modules; Settings composes its model and connection groups from `settings-connections.*.ts`. |
| `styles/globals.css` | Tailwind 入口 + 主题 token（`bg-canvas/bg-surface/ink 灰阶/shadow 三档` 等；组件禁写死色值，一律语义 token）+ markdown/滚动条/动画样式段 |

### components/（按域分目录）

| 目录 | 内容 |
|---|---|
| `chat/` | **MessageList**（底部跟随 + 脱离回底；行模型 `useMemo`，轮末行定位规则在 shared chat-rows）/ **SelectionToolbar**（对话区选中文字浮出菜单：添加到对话/新会话继续）/ **MessageItem**（纯分发壳）+ `message-actions.tsx`（复制/Fork/撤回按钮）/ **UserMessage** / **SystemMessage**（compaction 分割线 + mutex 通知）/ **AssistantMessage** / **Markdown**（贡献者可用 `onLink` 接管全部链接并跳过宿主知识导航；markstream-react 流式丝滑渲染，fade 关闭避免合成层闪烁；代码块只读编辑器关闭自动 decoration，样式覆写在 globals.css `.markdown-body`，见 PITFALLS）/ **ToolCallCard** / **SubagentRunCard**（独立行，有 sessionFile 可点开子会话）/ **TodoPanel**（呼吸灯 + 展开 morph 同一容器）/ **MetaGroup**（memo 折叠组 + 圆点行/分类统计行）+ `use-shown-working`（working→worked 滞后缓冲）/ **PreviewTicker** + `activity-ticker`（工作中预览行调度）/ **StreamingMarquee**（溢出 tail-follow，位移用 shared marquee-motion）/ **ImagePreview**（全屏多图，portal 到 body）/ **ErrorNote**（统一报错卡）+ **RetryNote**（自动重试瞬态行）/ **CenterOrb** + `center-orb-draw`（中央状态动画，绘制闭式函数）/ **TurnDiffChip**（轮末计时行 + 文件变更 chip；计时器运行中 1s 心跳跳动/定格）/ **RunInspector**（轮次模型/公开阶段/工具/子代理/usage/read paths/artifacts/publication gate）/ `meta-summary-label`（i18n 胶水） |
| `diff/` | **DiffSidebar**（右侧变更侧栏：按轮分组 unified diff + 内嵌 BranchRow git 分支行；开关在 SessionTabBar）+ DiffFileCard |
| `panel/ProcessPane.tsx` + `ProcessLaneView.tsx` | 六泳道过程页与历史轮次选择；只投影公开 transcript 回执，节点内保留运行明细，门卡动作只打开任务面板 |
| `panel/ContextPanel.tsx` | 右栏：总览 / 过程（内含「过程 · 变更」切换，`stores/ui.ts` `processView`）/ 产物；通用待办、授权与决策由 `panel/SessionOverviewSections.tsx` 展示。任务页由已安装 pi-core 的 `panel.tab` 贡献提供 |
| `knowledge/KnowledgeView.tsx` / `KnowledgeSurface.tsx` / `KnowledgeFallback.tsx` / `KnowledgeUiRoot.tsx` | 宿主知识页边界：`knowledge.page` 挂载整页，`knowledge.surface` 挂载设置、笔记、流程回执、Zotero 和机构访问面板；缺插件、停用或渲染失败时展示绑定状态、打开文件夹与插件管理入口（流程卡回退为空）；`KnowledgeUiRoot` 只订阅事件并更新 store，审核弹层由插件 `app.overlay` 贡献呈现。完整产品组件见下行外部目录 |
| `../drone-plugins/packages/desktop-ui-pack/ui/` | 知识 UI 权威源码：`entry.tsx` 提供整页、嵌入面板和审核弹层；`knowledge/KnowledgeView.tsx` 组合「总览 / 网络图 / 审阅 / 设置」与其他插件 `knowledge.tab`，`KnowledgeHome.tsx` / `knowledge-home-model.ts` / `KnowledgeSearch.tsx` 负责概览、分类和搜索，`KnowledgePanel.tsx` 负责维护设置；`api.ts` 只消费公开 DroneUI，文案在 `knowledge/{copy,zotero-copy}.ts`，样式在 `styles/`，组件回归同目录维护 |
| 知识双向链接与知识网络 | worker `noteLinks`（出链 + 反链；只写笔记名的 `[[x]]` 按文件名唯一匹配）与 `graph`（旧 `nodes/edges` 字段保持兼容，并附语义关系/镜像/健康元数据；按索引 revision 缓存 `view/limit/mergeMirrors` 快照）→ ui-service `knowledgeNoteLinks` / `knowledgeGraph` → IPC `knowledge:noteLinks` / `knowledge:graph` → 公开 `window.DroneUI.knowledge`；`../drone-plugins/packages/pi-knowledge/src/core/semantic-model.ts` 负责稳定清洗、镜像合并、关系分类、社区与布局；`../drone-plugins/packages/pi-knowledge/src/core/graph-cache.ts` 负责 revision 边界缓存；插件 UI `../drone-plugins/packages/desktop-ui-pack/ui/knowledge/` 下的 `KnowledgeLinks.tsx`、`KnowledgeNetwork.tsx` + `KnowledgeGraph.tsx`（网络图页签，支持语义/全部文件、聚焦/星云/浏览、节点信息卡；拖拽更新按 animation frame 合并）+ 纯布局回退 `graph-layout.ts`；入库自动关联 `../drone-plugins/packages/pi-knowledge/src/core/related-notes.ts`（`research_deposit_knowledge` 写入前检索相关笔记，正文末尾追加「相关笔记」双链） |
| 每日发现（新旧对照） | 领域：`../drone-plugins/packages/pi-knowledge/src/core/daily-discovery.ts`（扫描上次运行后更新的笔记、想法笔记正文）+ `../drone-plugins/packages/pi-knowledge/src/core/daily-discovery-prompt.ts`（提示词与解析，只由 backend 引用，避免进入扩展类型图）；ui-service `dailyDiscoveryContext` / `saveDiscoveryIdea`；宿主 `backend/src/services/daily-discovery.ts`（`DailyDiscoveryService`：默认开、每小时检查满 24 小时才跑、JsonStore `agent-daily-discovery`、模型 = 最近会话模型或首个已配置 provider）；IPC `knowledge:dailyDiscovery*`；插件 UI `../drone-plugins/packages/desktop-ui-pack/ui/knowledge/DailyIdeas.tsx`（知识库主页「新想法」：开关、现在运行、存为想法 / 忽略） |
| `composer/` | **Composer**（装配层 ~330 行，键盘事件分发）+ 三 hook：`use-composer-send`（ensureSession 懒创建/followUp 排队/停止先 clearQueue/发送失败草稿回填）、`use-slash-menu`（命令拉取+胶囊回填+导航）、`use-at-completion`（@ token 探测/续钻/胶囊弹回 + 消息开头的子智能体候选）+ 展示件 QueueBar/ImageTray/AttachmentChip/**SubagentChip**（@ 子智能体胶囊：Enter 直接派发）/**QuoteChip**（选中引用胶囊）/SendErrorBar + **ModelPicker** / **ThinkingPicker**（按模型 thinkingLevels 过滤+clamp）/ **PermissionPicker**（会话权限模式 chip：默认/完全访问）/ **SlashMenu** / **AtMenu**（子智能体组 + 文件组）/ **ContextRing** + 会话累计用量 `SessionUsageFooter`（移入会话输入区）+ 纯函数 `slash-filter`/`at-files`/`at-subagents`（S9：候选条件 / 过滤 / 合并 / 任务拼装）/`send-error`/`quote`（各有测试） |
| `session/` | **SessionTabBar** + SessionTab/TabPill（状态收拢到头像图标；dnd-kit 拖拽排序，DragOverlay ghost + 轴锁定；拖拽期间退出 drag-region）/ **SessionRail**（左侧会话轨道：细线变形胶囊 + dock 波浪；开关在设置-外观）/ **ApprovalDock**（权限审批：async respond 成功才移除面板，失败保留重试）/ **TrustDialog**（项目信任两选项）/ **UpdateButton**（顶栏更新按钮）/ `session-status`（顶栏与轨道共用的状态/标题纯逻辑） |
| `workbench/SkillsConnectionsView.tsx` | 技能与连接全屏页：按真实 skills/MCP/WebDAV/Zotero/机构访问/UI 插件状态展示能力，开关直接调用现有 IPC；知识库、Zotero 与机构访问配置抽屉通过宿主薄包装挂载 `knowledge.surface`，完整面板在外部 UI 包；状态页不把开关当在线证明 |
| `workbench/CapabilityListRow.tsx` | 连接器与 MCP 共用的能力行渲染（只有 MCP 行带开关；宿主连接器行只打开抽屉，T635 移除了闲置的 `connectors`/`connectorPending`/`toggleConnector`）：行数据（`CapabilityRow`）、状态枚举（`CapabilityStatus`）与状态配色（`statusTone`）的唯一归属，视图页只负责取数与开关动作；`SkillsConnectionsView.tsx` 再导出这些名字给既有消费方 |
| `workbench/PluginSourcesSection.tsx` / `DronePackageRow.tsx` | 插件页：受管 Drone 包列表由实时 `hostPlugins`（非 `unavailable`）与已配置的 `@gyoungwe/*` 包合并、去重排序，同一组名称传给 `BrowseSection excludePackageNames`；都为空时只显示本地 UI 插件行。`packageState` 把 `UiPluginInfo.builtin` 视为内置（只读、不查最新版），预设或用户安装的包可正常禁用/卸载/升级 |
| `settings/` | **SettingsDialog**（知识库和 Zotero 设置经 `knowledge.surface` 渲染插件面板；PANELS 注册表；分类 = 静态 + 「高级」分组〔知识库维护 / UI 插件 / 工作流总览 / SSH 主机〔ComputePane 主机登记，同一份登记表供 `ssh` / `ssh_hosts` 工具使用〕〕+ 插件 settings.panel 贡献动态拼接）/ **GeneralPanel**（语言/上下文管理二态/channel-watch 开关）/ **PermissionsPanel**（编辑全局 permissions.json：工作区边界 / 工具规则 + bash 模式表 **PatternTable**（↑↓✕、自保护行锁定表尾）+ 试算 / 高级（审计尾部、文件位置、恢复默认、放弃/保存）；纯编辑模型 `permissions-model.ts`，`PermissionsEditor` 按 props 渲染可单测）/ **AppearancePanel**（主题三段/背景图/轨道/中央动画；UI 插件管理移到 高级 › UI 插件）/ **SkillsPanel**（Tools & Skills：完整 Skill catalog + 默认折叠的 lazy capability/tool schema footprint/最近调用；工作流总览 **WorkflowOverviewPanel** 在 高级 › 工作流总览） / **McpPanel**（MCP 服务器状态/启停 + 「推荐接入」一键添加预设：shared `MCP_PRESETS`〔Playwright 浏览器控制〕→ IPC `mcp:addPreset` → backend `McpService.addPreset` 写用户级 mcp.json）/ **ExtensionsPanel** + `extensions/`（目录浏览/安装/卸载，subagent 包安装两段式确认）/ **UiPluginsSection**（高级 › UI 插件：总开关/插件卡/槽位指派） / **AboutPanel** / `providers/`（ProvidersPanel + ProviderRow 操作全图标化 / LoginDialog（交互登录对话框：OAuth + api_key 交互流）/ CustomProviderForm + ModelRowsEditor（逐模型行编辑器）/ BuiltinProviderEditForm（内置端点覆写）/ SubagentPanel（子代理模型偏好）+ `model-rows` 纯函数） |
| `settings/BackgroundJobsSettingsRow.tsx` | Settings → General: per-workspace background job toggle, daily token budget, and today's usage via `window.pi` |
| `projects/` | ProjectPage / SearchBar（日常选中时占位词取「日常」）/ ProjectSidebar（内置「日常」空间钉顶条目：canvas 底 + 细边框 + 咖啡 glyph，无删除钮）/ SessionPanel（新会话 = createDraftSession）/ SessionRow（hover 出诊断复制/删除）/ `date-groups` / ProjectBranchPicker（仅 draft 态渲染——真实会话项目绑死不可改；日常 draft 隐藏分支选择器，chip 显示「日常」）/ `diagnostics`（buildDiagnosticsText 纯文本） |
| `ui/` | Button（ghost/primary × sm/md × danger）/ Dropdown / Switch（统一受控开关，支持 indeterminate）/ **Tooltip**（自定义悬浮提示，新增提示一律用它不用原生 title；右缘元素传 `align="end"` 防幻影横向滚动条） |
| `ui/ActionSurface.tsx` + `ui/dialog-stack.ts` | 统一右侧交互面（Ask / Trust / 示例任务 / Wiki 审核）：顶部色条区分 accent/warn/danger，`height="fit"` 卡片或整高抽屉；焦点陷阱 + 关闭后恢复焦点；全局单栈只显示最上层（下层 `inert`），Esc 只交给栈顶 `onEscape`（未提供则吞掉，防止误关下层） |
| `chat/FirstRunGuide.tsx` + `first-run-status.ts` | 首次引导：两段式；探测知识库绑定 / Zotero / 计算主机的真实配置，全部就绪自动不显示，已配置项标「已配置」；打开设置不算完成 |
| `icons/` | 内联 SVG 集中管理；`icons.test.ts` 校验所有 path `d` 语法（防残缺数据被 Chromium 丢弃） |

## 「想改 X 改哪里」速查

| 想改什么 | 改哪 |
|---|---|
| 开屏动画（粒子光团 → 散场） | `renderer/src/styles/splash.css`（全部视觉与编排）+ `splash-dom.ts`（DOM/粒子参数）+ `splash.ts`（时长/单次标记）；首帧主题链 = bootstrap-theme.ts + window.ts + main/index.ts（`?theme=` 传参） |
| 消息气泡 / 代码块 / 高亮 | `components/chat/`（Markdown 样式覆写在 globals.css `.markdown-body`）；聊天代码块 = `chat/ChatCodeBlock.tsx`（Shiki 只读高亮 + 悬浮复制按钮，经 `setCustomComponents("chat-markdown", { code_block })` 注册到 markstream-react） |
| 首页大字 logo（手稿构造字标） | `chat/WordmarkConstruct.tsx`（空心描边 + 制图构造线静态 SVG，canvas 度量字形墨盒后离线固化；改设计重新烘焙）+ globals.css `--lg-ol/c1/c2/lb`（深浅各一套）；设计稿 `.local/design/pi-logo/wordmark.html`（H2 手稿构造） |
| 报错卡 / 错误分类 | `chat/ErrorNote.tsx` + globals.css（`.error-note*`/`.retry-note`/`.send-error`/`.toast` 段）+ `shared/src/errors.ts`（classifyLlmError 模式表 + 信封构造）+ i18n `error.*`；severity 色改 `--color-err/warn/info`（深浅各一份） |
| 工作中预览行 / 状态动画 | `chat/PreviewTicker.tsx` + `activity-ticker.ts`（minDwellMs 350）+ `MetaGroup.tsx`（状态行 orb + liveItems）+ `use-shown-working.ts`（1500ms 滞后缓冲）+ `CenterOrb.tsx`/`center-orb-draw.ts`（中央版，开关 ui-preferences）+ shared `transcript/meta-summary.ts`（圆点行/统计行） |
| 输入框 / 发送 / 停止 / 排队 | `composer/Composer.tsx`（装配层）+ `use-composer-send.ts`（发送/停止/取回排队）；草稿持久在 `stores/drafts.ts`；排队事件 `queue_update` + getFollowUpMessages |
| 模型快速切换 | `composer/ModelPicker.tsx` + `stores/sessions.ts`（models/currentModel/setCurrentModel） |
| 思考深度切换 | `composer/ThinkingPicker.tsx` + `stores/sessions.ts` + `lib/thinking.ts`（clamp 共用；后端 SDK 内再 clamp 兜底） |
| 文件与图片附件（选图/粘贴/拖拽/预览/门控） | `composer/Composer.tsx`（images state + Ctrl+V + 拖拽项目内引用/项目外导入 + imageInput 门控 fail-open）+ `composer/AttachmentChip.tsx`（@ 文件胶囊）+ `chat/MessageItem.tsx`（历史缩略图）+ `chat/ImagePreview.tsx`（全屏预览三处共用）；项目外拖拽导入走 shared `AppContract.importDroppedFile` → preload → `main/ipc/app.ts` 会话附件目录；事件流提取在 shared reducer，历史回放在 backend `toSessionMessages` |
| 结果查看器（侧栏资源预览） | main `desktop/src/main/file-preview.ts`（`previewLocalFile`：kind + 128 KiB 文本前缀 / gzip 解压 / 图片·PDF base64）；IPC `file:preview`；文件类型注册表（扩展名 → mime / text / language / previewKind，P1）`shared/src/file-types.ts`；格式映射 + 表格/序列解析 `shared/src/resource-preview-format.ts`；树（Newick）与多序列比对（Clustal/Stockholm/PHYLIP/比对 FASTA）解析 `shared/src/bio-preview-format.ts`；UI `diff/ResourceSidebar.tsx` → `preview/PreviewHost.tsx`（按 previewKind 分发，`preview/preview-registry.ts` 注册预览器 + 纯函数路由，P2）→ `ResourceTextPreview.tsx`（表格、序列、HTML 隔离 iframe、JSON、代码）+ `ResourceBioViewers.tsx`（`TreeReader` SVG 系统发育图、`AlignmentReader` 分窗着色 + 保守度）；交互 HTML = main `html-preview-protocol.ts`（`drone-html://<token>/` 只服务用户显式打开的 HTML 所在目录，响应 CSP 禁网；iframe `sandbox="allow-scripts"` 无同源）+ IPC `file:htmlPreviewUrl`；图标注 = `diff/FigureAnnotator.tsx`（图片 / HTML 图上点击落点写说明，「发送给 Agent」整理成文字插入输入框）+ main `figure-annotations.ts`（JsonStore `desktop-figure-annotations`，按绝对路径存 userData）+ IPC `figure:annotationsGet/Save`；入口 = 聊天 Markdown 链接 / 任务产物 chip / 卡片路径 → `stores/ui.ts` `openResourcePreview` |
| show_image 发图 | 工具本体 `backend/src/tools/show-image.ts`；实时 = shared reducer（pendingImages 缓冲，turn_end 固化排 assistant 之后）；历史 = `toSessionMessages` 的 `role:"image"`；渲染 = MessageItem image 分支（缩略图按数量分档） |
| subagent 独立行 | 工具 `backend/src/tools/subagent/`；提取 shared `src/subagent.ts`（extractSubagentRuns，结构检测不依赖工具名）；互斥通知 `subagent_mutex` → reducer system 消息（dedup by extensionPath）；渲染 `chat/SubagentRunCard.tsx` |
| 子智能体面板（右栏「子智能体」页签：可用 / 派发 / 本会话运行） | backend `tools/subagent/panel.ts`（`SubagentPanelService`）+ `services/subagents.ts`（`SubagentService`：`listAvailable/listSession/dispatch/abort/listRuns`）+ `session-service.ts`（事件 `observe` 与消息并回）；IPC `subagents:*`（`main/ipc/subagents.ts`）；事件 `subagent_run`（reducer 原地更新派发行 + `stores/subagents.ts`）；UI `panel/SubagentsPane.tsx` + `subagents-form.ts`、`chat/SubagentAvatar.tsx`（djb2 定色 + data-state 表情）、`chat/SubagentResultCard.tsx`、审批坞来源胶囊；输入框 `@` 选择器 `composer/at-subagents.ts` + `AtMenu.tsx` + `SubagentChip.tsx`（消息开头 `@name 任务` + Enter = 面板单任务派发；草稿 `drafts.subagent`）；文档 [subagents-panel.md](subagents-panel.md)；冒烟 `scripts/check-subagents-ui.mjs` |
| 日程页、晨间简报、给 bot 发消息、签名说明（T671） | `renderer/src/components/schedule/`（自写只读周网格，时刻只取 `listUpcomingRuns` 的 `at`；`BackgroundNotice` 开关提示）、`components/catchup/`（`ChatMain` 顶部卡；「看过了」= `markCatchUpSeen`，只收起发生过的）、`bots/BotMessageBox.tsx`（`postChannelMessage`）、`bots/ScheduleWhereFields.tsx`（例行任务的项目与补做）、`bots/SigningNotice.tsx`（Bot 页与设置页；重置要二次确认、回车不触发）；`stores/handoff-attention.ts` 读交接记录里的 `handled`，不再用 localStorage |
| 斜杠命令 | 面板 `composer/SlashMenu.tsx` + `slash-filter.ts` + `use-slash-menu.ts`；命令表 backend `slash-commands.ts`（draft 态走 listSlashCommandsForCwd）；**模板/skill/扩展命令 SDK 原生展开无需代码**；`/settings` 定位走 settings store `openWith()` |
| Zotero 文献库 | Architecture: `docs/zotero-literature.md`; setup and acceptance: `packages/extensions/src/zotero-literature.ts`; status/save/update: built-in `pi-research/dist/desktop-runtime.mjs`; UI: `../drone-plugins/packages/desktop-ui-pack/ui/knowledge/ZoteroPanel.tsx`; the `drone-research-ui` switch also disables the built-in managed package; MCP remains disabled by default. |
| 上下文压缩 UI | compaction_start/end → shared reducer 生成 system 消息 + compacting 位（**压缩期间 Composer 禁发**，SDK 拒绝压缩中的 prompt）；渲染 `chat/SystemMessage.tsx`（分割线，done 可展开摘要）；手动 `/compact [focus]`（focus 拼入摘要 prompt）；**压缩后 UI 历史完整保留**（SDK 只裁 LLM 上下文，jsonl 完整，reducer 只追加分界线） |
| 上下文蒸发 | backend `tools/context-evaporation/`（见 backend 表）；开关 = 设置 GeneralPanel 二态（默认蒸发，写 settings.json 单 key，2s 生效免重开）；调参 `scripts/replay-evaporation.mts`；观测 = log `context-evaporation` 行 + trace_custom |
| 上下文用量圆环 | `composer/ContextRing.tsx` + `hooks/use-context-usage.ts`（事件驱动刷新，与插件 host API 共用）→ IPC getContextUsage → SDK `session.getContextUsage()`（percent null 或无消息不渲染；<60% 灰 / 60-85% 琥珀 / >85% 红） |
| 会话用量与输出速率 | `chat/UsageSettlement.tsx` 的 `SessionUsageSummary` 在输入框上下文环悬浮提示里显示会话累计 token（`SessionUsageFooter` 保留完整明细卡）；`chat/TurnFooter.tsx` 在每轮完成后显示输出 tok/s；累计卡位于 Composer 输入区上方，明细仍可展开 |
| 审核卡片 | pi-core 同包 UI 消费安全 `UIMessage.taskView`，经 `chat.message` 贡献渲染任务验收动作；任务页经 `panel.tab` 贡献，动作仅走通用 `sessions.command` → `task-action`。宿主 `MessageItem` 仅提供普通消息默认呈现 |
| 每轮计时行 + 文件变更 chip + diff 侧栏 | 计时 shared `transcript/turn-timings.ts`（deriveTurnTimings；分量 = reducer 盖戳的 `UIToolCall.endedAt` + `runEndedAt` 定格 + 历史回放透传 toolResult timestamp）；变更 shared `transcript/turn-files.ts`（deriveTurnChanges）+ `chat-rows.ts`（行定位：每轮必有计时行，缺省不传 timings 保持旧行为）；渲染 `chat/TurnDiffChip.tsx`（timer 恒在首位）+ `diff/DiffSidebar.tsx`（含 BranchRow）；开关 = SessionTabBar 的 DiffIcon 按钮 + `stores/ui.ts` diffSidebarOpen |
| 顶栏 tab / 拖拽排序 | `session/SessionTabBar.tsx`（dnd-kit，DragOverlay ghost 拾起时实测宽度沿用原胶囊 + 轴锁定 + drag-region 退出）+ `stores/sessions.ts` reorderSessions（draft 无 sessionFile 只参与内存序） |
| 左侧会话轨道 | `session/SessionRail.tsx` + `stores/ui-preferences.ts`（开关持久化）+ `session-status.ts`（状态逻辑与顶栏共用）；逐帧截图 `scripts/shoot-rail.mjs` |
| 权限审批面板 | `backend/src/permissions/gate.ts`（队列）+ `session/ApprovalDock.tsx`（快捷键 Enter/A/D/Esc；await 成功才移除） |
| 会话权限模式（默认/完全访问） | 后端：`services/session-permissions.ts`（`SessionPermissionService` 内存态 map）+ `session-service.ts`（`get/setSessionPermissionMode`）+ `permissions/extension.ts`（fullAccess 审计分支）+ `permissions/audit.ts`；IPC `permissions:getMode`、`permissions:setMode`；前端：`composer/PermissionPicker.tsx`（chip）+ `stores/sessions.ts`（`permissionModes` map，draft 态转正在 ensureSession 应用）+ `use-composer-send.ts`。模式不落盘、不跨会话继承、重启归零（spec permission-mode D1） |
| 逐工具权限规则 | `backend/src/permissions/`（求值链在 extension.ts：deny → 临时区 → 多根边界读写分离 → 项目记忆 → ask）+ `project/workspace-store.ts`；enabled=false 只能手改 permissions.json（UI 无入口的逃生舱，设置页只出横幅）；设置页工作区根管理 UI 未实现，手改 workspaces.json |
| 权限设置页（设置 → 权限，编辑全局 permissions.json） | backend `permissions/settings.ts` + `config.ts`（`parseConfig` 显式布尔 / `serializeConfig` / `validateConfig`）；IPC `permissions:*`（`main/ipc/permissions.ts`）；renderer `settings/PermissionsPanel.tsx` + `PatternTable.tsx` + `permissions-model.ts` + `stores/permissions.ts`；文档 [permissions-settings.md](permissions-settings.md)；冒烟 `scripts/check-permissions-ui.mjs` |
| 项目信任 | backend `project/trust.ts` + `trust-loader.ts`；触发点 `stores/sessions.ts`（createDraftSession/setDraftCwd）与 `stores/projects.ts`（addProject）；弹窗 `session/TrustDialog.tsx` |
| 日常空间（非项目闲聊维度） | main `daily.ts`（目录）+ IPC `app:getDailyDir` → renderer `lib/daily.ts`（缓存/判定）；侧栏钉顶条目 `projects/ProjectSidebar.tsx`（选中后 selectedCwd=dailyDir，右栏/搜索/新会话全复用）；隔离 = `stores/projects.ts` deriveProjects 过滤 + deleteProject 守卫（有 projects.test.ts）；空态 chip `ProjectBranchPicker.tsx`（下拉钉顶「日常」项，draft 日常 ↔ 项目双向切换）；胶囊/轨道咖啡头像 `SessionTabBar.tsx`/`SessionRail.tsx`（余态白底黑字，状态色优先）；设计稿 `.local/design/ux/daily-space/` |
| 会话分叉 / 撤回 | backend `forkSession`/`recallMessage`（目标解析在 session/messages.ts；**agent 运行或压缩期间均拒绝**）；renderer `stores/sessions.ts`（fork 新 tab 打开并返回新 sessionId；recall 草稿回填 + COMPOSER_FOCUS_EVENT）+ `chat/message-actions.tsx`（ForkButton 挂轮次末段正文/RecallButton 挂用户气泡，运行/压缩期间禁用） |
| 对话区选中引用 / 引用胶囊 | 弹出菜单 `chat/SelectionToolbar.tsx`（selectionchange 缓存 + mouseup 显示；菜单 onMouseDown preventDefault 保选区；readOnly 不弹，busy 禁 fork）→ 草稿 `quotes: string[]`；胶囊 `composer/QuoteChip.tsx`；发送拼接 `composer/quote.ts`（buildQuoteBlock 置最前 blockquote）；「新会话继续」= forkSession 末条 assistant（entryId 优先/sourceText 兑底）→ 写新会话 draft |
| todo 面板 + compaction 恢复 | 工具 `tools/todo.ts` + 恢复注入 `tools/todo-reminder.ts` + 读取 `getTodos`；UI `chat/TodoPanel.tsx` + `stores/ui.ts` todoExpanded；reducer 提取 `tool_execution_end`；打开会话恢复 = loadSessionBundle 后 loadTodos |
| 会话自动命名 | `backend/src/session/naming.ts` |
| webfetch 工具 | `backend/src/tools/webfetch/`（SSRF 在 ip-guard.ts；截断/超时/重定向参数在 tool.ts） |
| 社区包目录（浏览/安装/卸载） | `shared/src/host-api/packages.ts` 导出 `PackagesContract` 和 `PackagesApi`，服务位于 backend `packages/catalog.ts` 和 `admin.ts`，UI 位于 `settings/extensions/` 和 `stores/catalog.ts`。 |
| provider 设置 / 交互登录（OAuth + api_key） | `shared/src/host-api/settings.ts` 导出 `SettingsContract` 和 `SettingsApi`，preload 以 `onProviderLoginEvent` 订阅 `settings:loginEvent`。服务位于 backend `settings/settings.ts` 和 `login.ts`，UI 位于 `settings/providers/`、`stores/provider-login.ts` 和 `stores/settings.ts`。 |
| 子代理模型/Thinking 偏好 | backend `settings/model-prefs.ts`；UI `settings/providers/SubagentPanel.tsx`（protected knowledge roles 同页，显式不可用时 fail-closed） |
| 自动更新 | `main/updater.ts` + `update-policy.ts` + shared `update.ts`；UI `session/UpdateButton.tsx`（顶栏）+ `settings/AboutPanel.tsx`（手动检查） |
| 主题 / 背景图 / Markdown 代码块主题 | `stores/theme.ts` + `styles/globals.css`（双套 token）；main `background.ts` + `pi-bg://` 协议（CSP img-src 含 pi-bg:）；UI `settings/AppearancePanel.tsx`；代码块主题走 `lib/shiki-highlighter.ts` 的 CHAT_THEME/RESOURCE_THEME + 组件内读 `stores/theme` |
| Toast | `stores/toasts.ts` + globals.css `.toast` 样式段 |
| 通用插件消息呈现 / 会话动作 | `plugins/session-api.ts` 复用现有 prompt IPC 并提供稳定的安全消息 hook；`MessageItem.tsx` 的 `chat.message` 槽位支持直接默认回退，合同见 `plugin-api/src/ui.ts` 与 UI SPEC。 |
| UI 插件（槽位/区域/面板/无头/热重载） | 运行时 `renderer/src/plugins/`（registry：headless activate/cleanup 生命周期）；构建/扫描 `main/ui-plugins/`（build/manager/config，已安装包完整树内容寻址并在代次变化后要求重新确认）；IPC `main/ipc/ui-plugins.ts`；类型 shared `ui-plugins.ts`；规范与内置插件 `desktop/resources/ui-plugins/`（SPEC.md / drone-ui.d.ts / skills / examples / builtin/，含 voice-alerts 语音提醒） |
| 语音提醒（任务完成/审批等待播提示音） | 内置无头插件 `resources/ui-plugins/builtin/voice-alerts/`（全局安静检测状态机 + `new Audio(dataUrl)`，激活/清理走 registry headless 生命周期；开关 = UI 插件面板的插件启用）；音频 = 插件 `src/assets/*.mp3` dataurl 内联，替换文件即热重载；主窗口 `backgroundThrottling: false`（锁屏/后台不节流提醒计时） |
| 新增 IPC 通道 | 见硬约束「四处同步」 |
| 新增设置面板分类 | 面板文件 + `settings/SettingsDialog.tsx` 的 `PANELS`（插件 settings.panel 贡献不用登记，registry 动态拼接） |
| 文案 | `i18n/zh.ts` + `en.ts` + `ui-plugins.ts`（`settings.uiPlugins`） |
| 示例任务（任务页签空态卡 / `/` 菜单「示例：…」/ 表单对话框） | 数据 shared `example-tasks.ts/json`；UI `components/tasks/ExampleTaskCards.tsx` + `ExampleTaskDialog.tsx` + `stores/example-tasks.ts`；菜单项 `composer/slash-filter.ts`（`exampleTask` 字段）；发送复用 `use-composer-send.ts` 的 `ensureActiveSession` + `prompt`；路径选择 IPC `file:pickPath`；文档 [example-tasks.md](example-tasks.md) |

## 本地文档（`.local/`，不入库，会定期清理——引用可能失效）

- `.local/docs/release.md` — 打包/发版流程（CI、签名、网络备忘）
- `.local/agent-work/spec/`、`plan/` — 临时设计规范/实施计划（按目录 ls 找，不逐文件索引；清理后引用即失效）
- `.local/agent-work/channel/<主题>/` — 跨会话沟通频道（channel-watch 扩展监听，配套 skill channel-pickup/design-handoff）
- `.local/design/` — 设计稿：`ux/error-system/`（报错卡定稿，项目设计语言基准）、`ux/lan_observer/`、`ux/turn_diff/`、`components/center-status-anim/`、`icons/` 等
- `.local/docs/research/` — 外部技术资料研究笔记
- `.local/docs/INDEX-full-2026-08.md` — 本次精简前的完整版索引归档（含实现细节）

`@gyoungwe/pi-knowledge/host` 承载语义 provider 配置验证、bounded request/response 与向量安全校验；宿主只负责凭据、同意和调度。

[P7 正式安装包验收](pluginization/p7-packaged-acceptance.md)记录 macOS 候选包与前序包的 A1/A2/A3 实测和未过项。原生 Pi 插件架构新增执行计划见 [P0–P7](pluginization/native-plugin-implementation-plan.md)，依赖与原生兼容覆盖清单见 [inventory](pluginization/native-plugin-inventory.md)。正式安装包的空可选 UI profile 回执见 [zero-optional-plugin evidence](pluginization/native-plugin-zero-optional-evidence.md)。`scripts/check-native-plugin-boundary.mjs` 是新增最终边界门禁，当前未清零。运行时生命周期在 `packages/backend/src/plugins/`，UI 绑定/context 在 `packages/desktop/src/renderer/src/plugins/runtime.ts`，应用级 owner 协调在 `packages/backend/src/plugins/coordinator.ts`，主进程窗口门面在 `packages/desktop/src/main/ui-plugins/runtime-bridge.ts`。

`backend/src/plugins/session-caller.ts` 从真实 SessionRegistry entry 提供规范工作区、会话代次及撤销信号；`desktop/src/renderer/src/plugins/caller.ts` 同步活动会话并携带主进程签发的 selection lease，防止旧界面请求在切换会话后被解释为新调用。无会话时显式使用 application scope；应用级后台可以被多个窗口共享。该通用机制尚不代表知识 UI 与原生工具已共用领域实例。

原生插件 P1 机制：`backend/src/plugins/{runtime,process-runtime}.ts` 管理独立实例/进程；`plugin-runtime-executable.ts` 校验随包 Node；`plugin-sandbox-ui.ts` 约束官方 Pi 基础对话请求；`session-engine/engine.ts` 同时启动扩展 shutdown 与 SDK abort，等待两者后销毁会话；`backend/test/session-shutdown-sdk.test.mjs` 回归真实 SDK 工具与关闭 hook 的双向等待；`shared/src/host-api/plugin-runtime.ts`、preload 和 `main/ipc/plugin-runtime.ts` 传递主进程绑定的通用调用。新知识 UI 同包及基础状态/写者迁移设计与证据在插件仓库 `docs/knowledge-ui-co-package-2026-10-26.md`、`docs/native-knowledge-runtime-plan.md`。

P2 原生/桌面共同 owner 最小接入：`backend/src/plugins/coordinator.ts` 持有 owner、真实 session 绑定及 UI lease；`backend/src/plugins/coordinator-native.ts` 编排 native bootstrap 与附件生命周期；`runtime-capabilities.ts` 执行逐调用 schema/effect/生命周期授权，`process-runtime[-worker].ts` 共用隔离进程协议传递原生只读工具和派生资源调用。`backend/test/native-runtime-owner-sdk.test.mjs` 用真实 SDK 两会话证明同进程 owner 与两种关闭顺序；它不是完整知识领域或正式安装包验收。`plugin-api/src/{native,resource}.ts` 是 1.3 候选的 type-only 可选合同；完整 hooks、publication proof 跨进程投影和其余知识 UI 方法仍未完成。

`backend/src/plugins/coordinator-options.ts` 定义 `PluginRuntimeBridgeOptions`，由 `coordinator.ts` 再导出。

`backend/src/plugins/file-capabilities.ts` 读取已批准根的稳定文件快照与配置，区分文件删除、根撤销和 JSON 损坏；独立 `application-state-write` 授权允许通过 JsonStore 执行受限 JSON CAS 写入，具体合同与并发边界见[状态能力](pluginization/native-plugin-state-capabilities.md)；`resource-capabilities.ts` 复用实际隔离进程、排空在途请求并管理资源，`@gyoungwe/plugin-api/node/reservations` 的独立 Node 实现由宿主资源管理器消费，在完整 owner 关闭后释放跨进程写者租约。`desktop/src/main/ui-plugins/desktop-resource-capabilities.ts`（由 `runtime-host.ts` 组装进受管运行时）在每次资源激活时明确选择只读数据目录及只读或独立授权的 JSON 状态目录，构造每插件私有缓存与能力 provider；其单元测试不代替正式 GUI 授权验收。UI 合同 v2 仅接受已验证的 installed desktopRuntime，旧 v1 合同保留；候选知识页已提供总览/搜索/刷新、阅读与审核迁移切片，其余领域迁移仍未完成。

知识候选 tarball 的独立实际 SDK 验收见 [packed knowledge runtime acceptance](pluginization/packed-knowledge-runtime-acceptance.md)：`backend/test/packed-knowledge-runtime-sdk.test.mjs` 及其 `backend/test/packed-knowledge-runtime/` 阶段模块使用真实 coordinator、只读会话条目和合成 Vault，验证 native/UI 同 owner、逐操作拒绝和双进程退出；默认门禁不设置 tarball 时明确跳过。[正式阅读 GUI 回执](pluginization/native-plugin-knowledge-reading-gui-evidence.md)保留任务守卫、恢复及退出的实际失败，不能与 SDK 通过互相替代。[原生事件适配](pluginization/native-plugin-event-adapter.md)说明逐 handler 的真实 SDK 串联与尚未支持的 publication proof 边界。

P2 后继的受控 Markdown CAS 写端口（workspace-write）与状态删除已通过真实临时目录、撤销、冲突、符号链接和同启用实例并发回归；正式安装包尚未消费该新写端口。

任务 UI 迁移兼容边界：`renderer/plugins/legacy-task-artifacts.ts` 仅保留已公开 1.x `helpers.taskArtifactLinks` 的原行为，无活跃宿主或知识 UI 消费；API 2 删除。`shared/task-workbench.ts` 保留安全投影类型与输入解码；`hostStatus` 仅标记可显示来源，不授予任务动作或发布权限。科研示例/首次引导仍在宿主，留后续插件贡献迁移。

`SessionControlService.command` / `session-engine/engine.ts` 提供中立已注册扩展命令派发；`session:command` 经 SessionsContract、preload 与公开 UI `sessions.command` 同步。缺命令不转成 prompt；取消、会话替换、恢复/只读和 runner reload 均拒绝过期操作。

任务状态路由/managed command、知识模型评审的早期同 tarball 双进程整合切片见[历史回执](releases/native-plugin-managed-knowledge-integration-2026-10-28.json)；后继统一来源与完整门禁状态以顶部 bb918979/1707f6c 检查点为准。

已安装包的声明文件/入口约束、聚合依赖来源选择和完整内容身份统一位于 `desktop/src/main/ui-plugins/installed-package-sources.ts`（服务 provides/requires/consumes 与 recordAdoptions 的解码在 `installed-package-declarations.ts`）；UI manager消费该模块。`discoverInstalledPackages` 将原生 owner 与可选 UI 投影到同一经过路径验证的包来源，并给运行时描述附完整内容 hash 与 required publication 声明；无 UI 包已接入真实 Pi loader 选中入口的来源解析；UI 编译缓存在 userData/ui-plugin-builds/<内容 hash>/，不修改安装包代次。`manager.runtimeSources()` 经 `BridgeOptions.sources` 向 native/service consumer 提供同一包描述与当前 hash 状态；它不把可见性当执行权限，激活仍需批准。UI 设置经 `withUiTransition` 只撤销真实窗口调用，原生会话 owner 保留；扫描同时保留 installationPath/nativeDeclaredPath；本应用内失效后旧描述只作为 unavailable 元数据，不能激活。包级显式启停、跨重启 required 期望及实际 selected-path 生命周期仍在后继实现。

共享 owner/任务事务、SDK 最终边界、原窗口问答、无 UI 来源发现与通用执行的后继整合及原失败保留见[本批回执](releases/native-plugin-source-owner-integration-2026-10-28.json)。插件 e713409 完整检查与干净五包重建通过；宿主新源码冻结门禁和正式安装包尚未完成，顶部旧门禁基线不变。

UI 清单 contributions 的纯 JSON 过滤位于 `desktop/src/main/ui-plugins/manifest-contributions.ts`；manager消费它，纯数据回归不再加载 Electron 二进制。

`scripts/plugin-api-dependency-policy.mjs` 是 `check:plugin-api --migration` 的依赖边界：仅允许双仓库已提交、同字节且匹配锁文件的私有 API 1.3.0 根开发候选；公开插件依赖仍禁止本地路径。正负回归见相邻 `.test.mjs`，本地候选不等于公开发布。

统一 API `2c4e3ecd`、插件 `1707f6c`、宿主 `bb918979` 的 [owner/services 检查点](releases/native-plugin-owner-services-cohort-2026-10-28.json)已通过独立完整门禁。知识 publication/UI 审核、SDK 私有协议和真实 Docker 的证据按各自范围保留；失败尝试已归档，正式安装包未运行，下一批领域迁移和最终 P6/P7 尚未完成。

P2 知识完整 native 消费者的第一条实际包工作流与明确剩余范围见[同包完整消费者证据](pluginization/native-knowledge-full-consumer-evidence.md)；尚未完成生产历史/导出、任务组合和正式安装包。

P2 生产当前分支的 stream / polling / reload / export 接线与真实同 tar 回执见[当前分支交付证据](pluginization/native-knowledge-current-branch-delivery-evidence.md)；其他分支、未打开历史、child、任务组合及显式旧 bridge 删除仍未完成。

P2 required owner 不可用时的基础 read、私有 provider 协议与 fail-closed 边界见[私有协议证据](pluginization/native-unavailable-provider-protocol-evidence.md)；这不是新的 publication proof 或持久化恢复授权。

P2 显式旧读窗导入的版本删除条件、独立授权与同包多会话关闭回归见[迁移证据](pluginization/native-knowledge-recovery-adoption-evidence.md)；导入不生成当前 read/publication proof。

P2 已打开会话的全树 HTML 历史来源与导出代次修复见[全树导出证据](pluginization/native-knowledge-full-tree-export-evidence.md)；官方 JSONL 当前 branch 语义保持，未打开历史仍未完成。

旧 specialist 的宿主算法已迁为 source-owned canonical loop；显式 legacy loader port、真实旧 UI/同 tar SDK 证据与临时 bridge 删除条件见[迁出证据](pluginization/native-knowledge-legacy-loop-migration-evidence.md)。
