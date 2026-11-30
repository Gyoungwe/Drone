# 原生 Pi 插件架构执行计划

2026-10-29 更新。用户已批准「通用宿主 + 可卸载功能插件」；执行方式见下方 2026-10-29 修订。依据：[架构设计](../superpowers/specs/2026-10-26-native-pi-plugin-architecture-design.md)。目标仍是完整功能与 UI 同包迁移，当前没有关闭整个目标。

## 2026-10-29 执行方式修订（用户确认）

1. **原生 Pi 对等降级为格式合规。** 官方 Pi CLI 独立运行科研插件不是使用场景。保留官方包格式（`package.json` 的 `pi` 字段或约定目录、标准 ExtensionAPI 入口、技能目录）和领域代码不依赖 Electron/宿主的边界；验收改为官方 Pi 锁定版与 latest 的安装/发现/加载/注册冒烟，作为插件 CI job。不再为每个领域维护原生 Pi 闭环与双适配器行为对等。已有原生 Pi 路径保留，不刻意删除。
2. **顺序执行、按阶段合并。** 不再并行推进 P0–P7；每个阶段完成后经 PR 合入两个仓库 main 并以 CI 结果为准。2026-10-29 先把当前整合分支合入 main 作为第一个基线。
3. **CI 即证据。** 回执记录 CI 运行链接、测试文件与提交；不再登记只存在于本机的 `/tmp` 日志路径与哈希。环境受限（root 下 chmod 注入、本机 Docker、正式安装包 GUI）的项照实标注。
4. **零领域宿主改为递减基线。** P6 的“无科研插件构建 + 启动 + 聊天冒烟”提前做成 CI 检查，记录当前领域依赖基线，只允许减少（同 `check:arch` 模式），各阶段把它往绿推。
5. **私有 API 候选改用 npm 预发布版**（如 `1.3.0-rc.N` 发到 `next` 标签），停止向两个仓库提交新的 vendored tarball。正式版仍按既有发布红线。
6. **P4 先做宿主签发的任务授权**，替换 `drone:task-write-consent` 的插件回调授权桥，再迁任务状态机与删除启动期 taskHost/coreHost。宿主侧已实现（[设计与实现](../superpowers/specs/2026-10-29-host-task-grant-design.md)）；插件 consumer 随任务状态机迁移接入。


当前标准门禁基线为宿主 `bb918979`、插件 `1707f6c`、私有 API `2c4e3ecd`（SHA-256 `b296da73…e4d70`，未发布 npm）：插件完整检查、固定源码干净五包重建、默认远程取包，以及宿主独立干净 checkout 的 npm ci、lint/typecheck/test/build/check:arch/check:plugin-api 全部通过。backend 2154 passed/17 skipped、Desktop 966 passed/1 skipped、Plugin API Node 17/17、根 Node 31/31；两组真实本机 Docker 验收均启用。完整命令和日志哈希见[宿主门禁回执](../releases/native-plugin-owner-services-host-gates-2026-10-29.json)，匹配包及真实 SDK 范围见[owner/services 检查点](../releases/native-plugin-owner-services-cohort-2026-10-28.json)。native boundary 仍 INCOMPLETE（build15/manifest10/type5/runtime1/resources21/required locks4），本检查点通过不关闭 P0–P7。

原 `93d2ad1f` 的八处 backend 失败、`ecc86cc4` 的三次传输/Docker daemon/孤立 checker fixture 失败均保留于检查点链接的归档；原八处故障已由后继定向和独立完整门禁覆盖。ChannelWatcher 通过实际文件快照核对修复无原生 hint 时的漏报，64 个生产默认周期实测及完整门禁通过。知识只读 write hooks 仍拒绝，普通聊天不以环境变量推定 guard。后继知识恢复/完整树、任务 native provider/持久回执和 Inquiry 标准 Pi/runtime/UI 已在两个 `codex/native-domain-owner-cutover` 分支整合，插件 `e4fbead`、私有 API `e41cf906` 已统一并完成插件完整检查、六包干净重建及默认远程 fetch。宿主 `6994091c` 首轮完整测试 backend2205 passed/2 failed/17 skipped、Desktop970 passed/1 skipped；两处旧 fixture 已修于 `875821d0`、`36d12a0f`，根定向5+2项通过，修复后的完整根门禁尚未重跑。另有最终 tool_call 参数变换后的权限绕过已在子代理真实 SDK 合成文件中复现，修复未合根；不把此开发路径问题推断为所有旧公开版本问题。详见[完整交接](../handoff-2026-10-29.md)及[新候选回执](../releases/native-plugin-domain-owner-cohort-2026-10-29.json)，本轮没有新正式安装包。

## 当前阶段状态

| 阶段 | 完成条件 | 当前已证明 | 仍未完成 | 依赖 |
| --- | --- | --- | --- | --- |
| P0 | 依赖/数据归属清单、原生 Pi 兼容矩阵、可重复领域扫描 | 33 API/41 事件/28 UI 声明盘点；真实 SDK 主/恢复/子会话 onError、Desktop RPC/28 UI 支持或明确拒绝、MCP/状态、沙箱诊断、managed prompt mutation、两条 process 工具 metadata/进度与真实拒绝 | managed ctx/getter；locked/latest 完整矩阵；扫描仍 `INCOMPLETE`。Desktop 28 UI 成员/RPC/status/审批取消已整合，待最终包复验 | 无 |
| P1 | 通用 runtime 生命周期、来源绑定、权限、隔离、UI 调用与撤销 | 正式包应用 owner、会话切换、停用/拒绝/恢复/退出切片；来源变化撤销；本候选逐请求取消、实际 provider abort、双窗口同会话批准分离与真实 native 模型能力 | 显式整包启停（UI 开关不等于 native 停用）、正式包销毁失败回执；各领域同候选完整生命周期复验 | P0 |
| P2 | knowledge 服务、worker、schema 和 UI 同包；删除宿主领域装配与专用路径 | 同 tarball 的真实受限双进程/SDK owner 与 UI 读写授权；canonical 审核/history/undo、partial→retry Vault 仅写一次及完整退出；完整 prepare/read/search/delegate/check/publication、实际 parent thinking 继承、当前 branch 事件/历史与异步导出投影；新候选实际恢复两阶段导入及完整树导出 | 离线完整历史、任务 provider 完整协作、其余旧状态迁移；宿主领域操作/IPC与旧资源删除；正式 GUI | P1 |
| P3 | research、来源连接器、引用/Zotero 的领域 API 与页面迁移 | 安装 host fail-closed；真实生产 summary review→delivery→回读→receipt；4 个隔离 specialist 与单独摘要 reviewer、拒绝/rollback/CAS/路径回归 | 仍有迁移期宿主 FS writer；完整 Zotero/研究 owner 与页面归属；本候选连接器/写入正式 GUI；上述测试不覆盖全部 protected Wiki reviewer | P2 |
| P4 | tasks、编排、领域记忆及 UI 迁移 | knowledge 停止隐式任务 guard；真实 SDK 无 core 的基础 read/write/bash 与权限拒绝、两种安装加载顺序及 24 项任务回归；typed core 与 milestone 规则；canonical 状态机/guard/owner 已归插件，宿主 tasks 与反向 workbench port 删除，真实多会话/registry 隔离与恢复；验收卡/任务页同包 UI、显式 command、取消后无迟到写入与 UI 移除/恢复同 owner | 动态 native 包启停、科研示例/引导与领域记忆、正式 GUI | P2 |
| P5 | analysis/evidence 与 discovery 的可卸载实现；依赖经显式合同管理 | discovery 算法/状态归插件，宿主注入机制；无插件不构造旧实现/登记存储；同 tarball 共享 native/UI owner、显式状态绑定与独立/旧 writer CAS 交接；实际 SDK+已安装 UI/独立 Pi→本机 Docker 执行与回执、五种容器清理；新候选 Inquiry 原格式 SQLite/WASM、标准 Pi/安装后 UI/SDK 共享与原库恢复 | critic/multipath/eval/export、Inquiry 自动事件/rerun 与旧宿主接缝删除、B5 正式 GUI；完整分析/证据控制器与 UI 迁移、同候选工作流验收 | P3/P4 |
| P6 | 科研能力成为可卸载预设；删除构建/锁文件必需依赖与旧路径 | 已由 PR #471/#472/#473 合入 `main` `a285a5d4`：`check-zero-domain` `ZERO`（8 项全 0），`Zero-domain host` CI 上线；随包预设首启安装、卸载不回装（D-P6-1=A） | — | P2–P5 |
| P7 | 双仓库最终门禁、同 tarball 原生会话、正式包零插件及升级/停用/回滚 | macOS arm64 未签名候选 `154e5fbd`（0.33.4，含 T646、T649）实测：零领域首启聊天、随包预设、T643/T646 修复（销毁失败后一次退出、同次运行内再启用被拒、重启后可启用）、dispose 抛错/500 ms 超时强杀 worker ESRCH、已发布 pi-evidence 与 pi-knowledge 安装（拒绝/允许、隔离 worker、绑定隔离知识库后 index 资源首次创建与只读检索、停用、卸载）、升级读旧会话与回滚读新会话、`--lifecycle-fixture`、已发布 pi-research 0.4.1↔0.4.0 回滚（[P7 正式安装包验收](p7-packaged-acceptance.md)） | 已发布插件两项经驱动代理加 gh 登录身份完成（匿名 GitHub 额度被共享出口占满，宿主只能匿名访问）；前序 0.33.3 包的回复与退出按新口径只记录；四项外部验收不在本轮 | P6 |

## 当前未完成项

1. 完成 P2–P5 的领域实现和 UI ownership，删除对应宿主装配与临时路径；切片合同、loader 与定向测试通过不等于领域迁移完成。
2. 完成 discovery 共享 owner/执行/Inquiry/B5 GUI 与任务界面；原生只读工具及真实 Docker 清理已整合，无 core 的隐式 guard 阻断已修复，canonical 任务 owner/UI 已整合，继续迁移科研示例/引导与整个 native 包动态启停。WebDAV/inquiry 的既有归属记录保留，不借本次状态同步扩大边界。
3. 当前工作分支四包源码锁已同步为 `e4fbead`，最近完整门禁检查点仍为 `1707f6c`；这些锁仍是迁移期构建必需依赖。继续删除这些领域锁与旧资源闭包，证明不下载科研插件也能独立构建，而不是仅把版本同步当作 P6 完成。
4. 使用同一候选 tarball 完成原生 Pi 真实会话、正式安装包的领域 GUI、Vault 写入回读/回滚与完整生命周期，包括销毁失败。既有通用宿主和公开 pi-evidence 切片保留其已证明范围。
5. `bb918979/1707f6c` 冻结检查点的双仓库标准门禁已完成；后继 `e4fbead` 插件完整检查通过；宿主 `888ebebc`（`a3c03643` + 最终工具参数权限复核）从全新 worktree 的 npm ci 起完整重跑：lint/typecheck/check:arch/build/check:plugin-api 通过，backend 2187 passed/43 skipped、Desktop 970 passed/1 skipped、根 Node 31/31；backend 两项 chmod 故障注入在 root 下无法生效而失败，以非 root 用户单独重跑 17/17 通过（环境限制，不改写为 root 下通过）。最终参数权限：后续扩展就地改写已批准参数的直接与嵌套 `executeTool` 两个真实 SDK RED 已复现（越界文件实际写出）并转绿，见 [PITFALLS](../PITFALLS.md#权限门控之后的-tool_call-参数改写)。仍须关闭领域边界门禁。第 2 步整合：插件 `f3b349c` = `e4fbead` + Inquiry 事件投影器/Discovery 可选 Inquiry 消费者（`241e4e0→994abc6→26bd950` 的 cherry-pick）+ 候选 CI 修复；官方 build 重建后与已提交产物零差异，重新打包的 Inquiry/Discovery SHA 与交接记录的 `4c5ea333…`/`621c6893…` 逐字节一致；插件仓库 GitHub CI 首次在候选分支完整通过（含 test:pdf）。宿主整合 resource 逐请求 signal（`5c0a7c08→267e2cfb→293ece45`，Linux 21/21）、Inquiry SDK 验收（`687a7c41→0ce3ecf5`，安装包真实 SDK 5/5）与 WASM worker 测试；四个必需锁指向新插件提交，默认远程 fetch 重建哈希不变；完整宿主门禁同上口径通过（backend 2188 passed，root 环境的两项 chmod 注入除外；Desktop 970；根 Node 31/31）。`83153d9e`（子代理未完成的参数权限重构）已由 `888ebebc` 取代，不整合。P2 实际 child 只读策略已实现（[设计](../superpowers/specs/2026-10-29-native-child-session-design.md)）：插件清单显式声明 `nativeChildSessions`；子代理子会话经独立注册表与 `pluginSessions` 合并视图获得真实只读条目；知识包按 child 事实与自身绑定在调用时决定，宿主 `binding.json` 读取与进程内只读知识分支删除；插件单测 4/4、安装包真实 SDK 3/3（read-local 读取仅限只读能力并带未核实标记、无文件权限仅标记、未信任项目不加载插件）。历史全量或直接 workspace 检查不替代未来最终候选的根命令与正式包验收。

## 后继并行工作

已冻结检查点 `bb918979/1707f6c` 的源码、干净包、真实 SDK/受限 worker、实际 SDK+已安装 UI/独立 Pi→本机 Docker，以及完整宿主标准门禁已验证。Docker runner 仍使用本机已缓存镜像、`--pull=never`、无网络与仅执行目录写入；这不代替正式 Electron/DMG GUI。

后继 `e4fbead/e41cf906` 已整合知识恢复显式导入、完整树导出、可选探测 timer 清理，任务 live/last-durable 回执、host-only native provider/数据，以及 Inquiry 原格式 SQLite/WASM、二进制 CAS、旧 writer 租约和同包 Pi/UI。统一 API、插件完整检查、六包干净重建与真实 Inquiry 三路验收已通过；宿主修复后整轮仍待复验。子代理后继的 resource 请求 signal、Inquiry event projector/Discovery provider 消费已冻结待整合；实际 child 策略、持续任务授权/续作/PDF、最终工具参数权限修复仍在推进。源码、未提交工作、精确 SHA 与恢复顺序见[交接文档](../handoff-2026-10-29.md)，不把子代理切片提升为阶段完成。

P3 研究/Zotero 与 P5 分析/证据完整控制器、页面和旧宿主业务删除仍是主体剩余工作。P4 已于 2026-11-08 完成（Drone #270–#272、drone-plugins #17；pi-core 以只读内置包走受管运行时，启动期 taskHost/coreHost 与旧权限桥已删除，见 [P4 交接](../handoff-2026-10-29-p4.md)）；P6 删除四个必需领域锁及构建/资源闭包，证明不下载科研插件也能独立构建、启动和聊天；P7 以最终同候选正式安装包验收完整 GUI、销毁失败和升级回滚。目标保持 active，既有四项外部验收和暂缓范围不变。

此前阶段性后继状态已归档至[历史快照](../archive/native-plugin-owner-services-plan-status-through-2026-10-28.md)，历史未完成描述只适用于记录时的来源版本。

## 检查与证据规则

- `check:native-plugin-boundary` 当前仍为 `INCOMPLETE`；静态清零也不能替代真实启动与安装包证据。
- 单元/fixture/loader 测试只写“测试通过”；只有真实会话或正式安装包实际覆盖的行为可标记对应切片 PASS。
- 包来源与授权按持久化的 packageName→{root,hash} 安装代次绑定；入口或嵌套依赖内容变化需重新授权。
- 新接口按设计版本化，旧 npm 版本不可变；未发布候选与已发布版本必须区分。
- 主代理负责集成、共享合同、端到端和最终门禁；子代理按 runtime、UI、领域迁移分工，共享文件先明确 ownership。

## 保留但不属于本目标

旧计划的四项外部真实验收保持未完成：Zotero 云端/身份冲突、用户自有认证 MCP、Protocols.io 写入、其他平台真实桌面。它们不属于本轮 P0–P7 的完成条件，也不能被本轮本地测试改写为 PASS。恢复配置见[阶段状态汇总](../plan-final-status-2026-10-26.md)。

MinerU/GROBID、B8 云端协作及 B8-2 保持暂缓/按用户要求暂不实施，不新增基础代码。

## 执行记录

2026-10-28 新记录的移出部分见[检查点日志归档](../archive/native-plugin-checkpoint-log-through-2026-10-28.md)。

只保留最近 30 条去重记录，描述各切片发生时的状态；后续替代关系以本页“当前阶段状态”为准。更早及重复原始记录见[完整历史](../archive/native-plugin-implementation-plan-through-2026-10-27.md)。

- 2026-10-27：discovery host seam contract：`@gyoungwe/plugin-api` 新增版本化 `DiscoveryHostLoader`/`DiscoveryHostPort`（status、kernel session 基础操作），backend 通过 `BackendOptions.discoveryHostLoader` 暴露显式 `discoveryHost`；当前 native `DiscoveryService` 仍为权威实现，loader 只建立注入合同，未切换默认 IPC 或 runtime 依赖。plugin-api build、backend typecheck、create-backend 32 项回归与 Biome 通过，完整 discovery 插件迁移仍未完成。
- 2026-10-27：Desktop discovery wiring：通用已安装包发现器按 `discovery` capability/export 发现 host loader 并注入 backend；optional-plugin-hosts 10 项回归、Desktop typecheck/Biome 通过。当前仅完成发现/注入边界，B5d–B5f 算法与 native IPC 仍由宿主实现。
- 2026-10-27：`30646945` 扩展 DiscoveryHostPort 与可选 host-owned factory，固定后续把 B5d–B5f 从宿主移入可卸载插件的合同；`36a2569f` 同时删除 research connector/write 的重复兼容 facade，保留领域服务中的空 registry fail-closed。两片均通过针对性回归与类型检查，完整实现和真实账户验收继续列为未完成。
- 2026-10-27：`c7ca4736` 将 discovery 的四组只读列表 IPC 接入已安装 host 优先路由，并保留 native fallback；`5f10468f` 让 tasks/workbench 接收已安装 `TaskHostLoader` 并复用其 registry。两片分别通过 2 项 Desktop IPC 回归与 35 项 create-backend 回归，完整 discovery B5d–B5f 和任务状态机仍未关闭。
- 2026-10-27：`d07ec700` 完成 tasks capability 的 Desktop 通用发现与宿主注入，11 项 optional-plugin-hosts 回归、Desktop typecheck/Biome 通过；pi-core 仍未声明 tasks host entry，因此暂不标记真实任务插件或 P4 完成。
- 2026-10-27：插件 `279268e` 已补齐 pi-core 的 tasks capability/`taskHostLoader`，pi-core 独立 check 通过；宿主发现链现在具备实际包入口，但完整 workbench 状态机与正式安装包 GUI 仍未关闭。
- 2026-10-27：合并后宿主 backend 全量 259 files/2087 passed/18 skipped，插件仓库 `279268e` 全量 check exit 0；当前仍按计划保留 knowledge 锁定版本同步、完整 discovery/workbench 迁移、正式 GUI 与外部账户验收缺口。
- 2026-10-27：`b3895779` 为 tasks host contract 增加可选 workbench client 并接入宿主 runtime；未安装或未提供 client 时继续 fail-closed/兼容 registry。该 slice 通过 create-backend 35/35，但 pi-core workbench host 实现和完整 P4 仍待后续。
- 2026-10-27：插件 `8ce3ab7` 新增可独立安装的 `pi-discovery@0.1.0` 只读 host 包，workspace check 通过；宿主锁定、执行类能力和完整 B5d–B5f 迁移仍未完成。
- 2026-10-27：`4f327fb`/`4b5c87ac` 完成 task host workbench client 的首条接线，`d1ccc2e`/`d8f7b731` 完成 knowledge topic list/archive 的安装 host 路由；这些切片均通过定向测试，P2/P4 完整领域迁移仍保持部分完成。
- 2026-10-27：正式 arm64 包公开 `pi-evidence@0.1.1` install/update/remove 回执已补入 `6cdbc1f1`，跨版本公开回滚、同候选 tarball GUI 和销毁失败继续保持未完成。
- 2026-10-27：`212c6ef`/`e5c46c16` 将 knowledge memory/daily-discovery 四项操作接入安装 host，create-backend 37/37 与插件 host-loader 5/5 通过；P2 其它 compatibility.call、完整 UI ownership 和正式 GUI 仍未完成。
- 2026-10-27：Cloud boundary audit 确认 WebDAV credential/network/write/CAS 仍是宿主基础设施，未拆出只读假垂直；P2 后续继续处理剩余 compatibility.call 与完整 knowledge UI ownership。
- 2026-10-27：`13ea239`/`54de5567` 将 knowledge maintenance topic 与 Wiki proposal staging 接入安装 host，保留 revision/CAS 与无插件 fallback；create-backend 38/38、插件 host-loader 5/5 通过，P2 仍未完成全部 UI/compatibility 删除。
- 2026-10-27：P2 reviewer/worker 接缝继续收口：宿主 `9d1218ec`/`a0731632` 通过 `knowledgeHostLoader.backgroundReviewer` 注入已安装知识插件的后台审阅器，并以显式 compatibility fixture 保留单元测试；插件 `042ba7b`/`8a581c5` 同步 reviewer factory、临时 bundled host worker 查找和 host-loader 回归。backend 全量测试 259 files/2085 passed/18 skipped，插件完整 `npm run check` 通过；正式插件版本与 `plugins.lock.json` 的 0.2.1 仍未同步，因此 clean-install gate 继续保持未完成。
- 2026-10-27：P3 research host-neutral cleanup：`36a2569f` 将无插件 connector/write registry 直接收拢到领域 service，删除 backend 生产路径上的两个 compatibility façade；不改变 host loader 注入优先级或 fail-closed 行为。定向 46 项回归与 typecheck/Biome 通过，P3 真实来源连接器和写入验收仍保持部分完成。
- 2026-10-27：知识 maintenance 真实 worker 回归补齐 canonical/mirror 标题、metadata、revision、CAS、并发编辑保留、symlink 拒绝与 Wiki proposal staging；插件 `11154ae` 的 knowledge 45 files/356 tests 通过。宿主 `ee52a9c3` 删除无插件时的 `.pi` maintenance 动态导入，create-backend 39/39、backend tsc/Biome/arch 通过。未将 fixture 当作正式 GUI。
- 2026-10-27：discovery 历史记录四类投影与 native writer 的候选 tarball 回归 2/2 通过（宿主 `86d7e972`、插件 `11154ae`）；插件 `9646a53` 修正 suite event bus fixture 后，独立 archive+clean npm ci 的完整 `npm run check` exit 0，真实 SDK 1.1.0/latest 1.4.0、clean install/smoke/pack 均通过。完整 B5d–B5f 仍未关闭。
- 2026-10-27：宿主 `c29c5037` 独立 checkout 的 npm ci、lint/typecheck/test/build/check:arch/check:plugin-api 全部通过，未设置 DRONE_PLUGINS_DIR。知识源码锁固定 `11154ae`/0.3.0/SHA-256 `fa122723…e4fd71`，默认远程 fetch 通过；backend 2091 passed/21 skipped、Desktop 910 passed/1 skipped，公开 UI 包单独干净安装 gate 通过。初次环境缺失与 GitHub TLS 失败及重跑结果均保留；该结果不覆盖在途任务/discovery/UI 整合，见[机器回执](../releases/native-plugin-clean-host-2026-10-27.json)。
- 2026-10-28：插件 `1d349f0` 保留 UI 历史与双亲，整合 typed core 与 actual discovery；后继 `b1c11f3` 含 worker 预检修复及真实生成物。完整 `npm run check` exit 0：knowledge 503、research 164、core 25、discovery 6，以及真实 SDK 1.1.0/latest 1.4.0、clean install/suite/PDF；同包源码恢复不等于完整 owner/UI/GUI 完成。
- 2026-10-28：宿主 `400744bf` 删除旧 pi-core 源码，build/smoke/compat 仅验证 vendor；milestone 规则归插件。discovery 算法/状态归插件，宿主仅注入 runner/授权/JsonStore/项目 Inquiry；候选 73 项定向回归覆盖重启、拒绝、路径、隔离和旧 journal 原字节。native/B5 GUI 与 legacy guard 仍未关闭。
- 2026-10-28：首次整合全测 8 项失败已修：合法 BUSCO 版本/counts、异步 policy/timeout、0.3 service constructor、真实 thread exit 观测；worker 严格预检失败保留 live writer，同时保留单 writer 约束。四包由 `b1c11f3` 独立 archive+clean ci 重建并锁 SHA-256；无开发源码 override，未执行 npm publish。
- 2026-10-28：冻结宿主 `6c9400c6` 的 lint/typecheck/test/build/check:arch/check:plugin-api 全过，backend 2107 passed/18 skipped、Desktop 910 passed/1 skipped、根 Node 24/24。沙箱真实拒绝/声明与 managed prompt mutation 的 SDK 回归已包含。native boundary 仍 exit 1/INCOMPLETE：runtime 1、type 6、required locks 4、packaged resources 21；详见[整合回执](../releases/native-plugin-integrated-host-2026-10-28.json)及[API 盘点](native-pi-api-compatibility-matrix.md)。
- 2026-10-28：P0 宿主诊断/通知收口：9a5471d5/2f9b6d16/5897667d/77ee4f8e 为 custom/theme 提供真实失败，持续记录 hook 错误，主/恢复/子会话通知沿通用 Event/preload/toast 传输并随生命周期撤销，不进 raw trace、不再依赖知识模块；真实 SDK 与 renderer/preload 回归通过，未关闭全部 33/41/28 API 矩阵。
- 2026-10-28：P4 安装激活修复：knowledge 只通过现有同会话 event bus 获取当前 core journal，不再隐式装 task guard；core 修正 session journal/验收 schema/回调 runtime 接线。24 项真实 SDK 任务回归通过，宿主状态机及 UI 迁移仍留在独立分支。
- 2026-10-28：P3 生产 delivery handle 实际接入摘要工具；真实 ledger/revision 与当前模型审阅后才写入/回读/commit receipt。4 隔离 specialist 与独立摘要 reviewer、malformed/unknown/source drift 拒绝、rollback/人工编辑/summary-history symlink 边界通过；不以旧手写 answerable metadata 充当成功。仍有宿主 FS writer，未关闭 P3。
- 2026-10-28：固定宿主 5e0c9aab、插件 f4a530a 的六项标准门禁全过，backend 2128/17 skipped、Desktop 912/1 skipped、根 Node 24/24；真实 packed knowledge 双进程/SDK 回执匹配 SHA60e6b071…5033，关闭清零。native boundary 仍 15/11/6/1/21/4、INCOMPLETE；P2 28819ba/3047f28 的完整审核进程候选待整合，正式新 GUI 未运行。
- 2026-10-28：P2 canonical Wiki review/history/undo 与 private signed replay 已整合，CLI/Desktop 共用算法与 scoped IO；同候选6d7033cb…63b5ab 真实进程/SDK验证授权拒绝、partial→retry Vault仅写一次、history/undo、双进程/SQLite/租约释放。完整 hooks/proof、模型审核和最终 GUI 仍未完成。
- 2026-10-28：P4 canonical owner/guard迁入插件，宿主 packages/tasks 与反向 workbench port 删除；无 core 基础工具、多会话/registry隔离、任务持久化恢复、9个生产SDK场景与core29+170通过。P0两条process标准metadata/onUpdate、并行/取消/迟到回调和加载失败后read通过；完整API与任务UI待后继。
- 2026-10-28：冻结宿主 fd4c5040、插件 dd7effc 的双仓库标准门禁与固定源码独立重建通过；backend1957/17 skipped、Desktop912/1 skipped、root25/25、knowledge528。首次复用checkout旧任务node_modules空壳失败与清理后完整重跑已保留；native boundary15/10/6/1/21/4仍INCOMPLETE，无新DMG/npm发布/main合并。
