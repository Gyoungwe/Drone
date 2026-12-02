# 插件构建与宿主热插拔计划

状态：实施中（2026-10-20 审计）；不改变现有插件 API，不启动 B8 云端协作。H1/H2 与 UI 层 H3 已有实现/包级证据，worker 排空、失败回滚、生命周期事件和下一会话显示仍未关闭。

## 目标

`drone-plugins` 是插件源码、构建、打包、发布和兼容矩阵的唯一权威位置。Drone 宿主只通过公开 npm tarball 或用户明确选择的本地 tarball 安装插件，校验 manifest、完整性和 host API 版本后，运行时发现并管理插件。新增能力的常规路径变成：插件仓库实现 → CI 构建/真实 Pi 回归 → 发布版本 → Drone 安装/启用，而不是把领域实现重新复制到宿主仓库。

“热插拔”按宿主层级定义，不能把所有代码都在任意时刻替换：

| 层 | 支持的重载时机 | 说明 |
| --- | --- | --- |
| Desktop UI contribution | 运行中启用、禁用、重载 | 由 UI plugin manager 重建 contribution registry；失败时恢复上一份 manifest |
| Knowledge worker / connector worker | 会话边界或 worker 空闲时 | 先取消或排空旧 worker，关闭连接和凭据句柄，再切换版本 |
| Pi extension / skill | 下一次 Pi 会话 | 当前会话保留已加载扩展；新会话使用新版本 |
| Electron main / preload | 应用重启 | 不能在已有 preload 或 IPC 表面上替换字节 |
| 正在执行的科研任务 | 任务完成、取消或明确分叉后 | 不允许升级中途替换执行器、容器或 provenance 依赖 |

## 分阶段门槛

### H1：插件产物与宿主安装边界

- 在 `drone-plugins` 为每个包生成自包含 tarball、manifest、`build-manifest` 和 registry integrity。
- Drone 的安装器只接受 registry tarball 或用户选定的本地 tarball，写入 staging 目录后原子切换到版本目录。
- **负责人决定（2026-12-02）**：第三方 Pi 包另外允许 git 来源（https/ssh，URL 不含凭据）和本地路径（单个 `.ts/.js/.mjs/.mts` 文件或目录），覆盖上一条对这两类来源的限制。实现为 `PackagesContract.previewPluginSource` / `installPluginSource` / `listPluginSources`（`backend/src/packages/plugin-source-install.ts`、`source-tree.ts`），必须保持以下保护：
  - 两步确认：预览返回包名/版本、将运行的扩展、依赖、文件数/体积、冲突，以及 git 提交 SHA 或本地内容 SHA-256；安装时重新解析，完整性与预览不一致即拒绝。
  - 先暂存再启用：复制到 `<agentDir>/drone-sources/`（本地来源不原地加载），写入后回读内容哈希，`drone-sources/records.json`（JsonStore）记录来源、提交和哈希并回读，然后作为本地源交给现有包生命周期（下一会话生效或重载）；卸载走现有 `removePackage` 并删除暂存副本与记录。
  - 第一方身份：`@gyoungwe/*`（含 `plugin-api`）、内置包名一律拒绝，只能从带 SHA 校验的 Release 安装；声明 `drone` 宿主/桌面入口或 `plugin.manifest.json` 的包也拒绝，git/本地包只获得普通第三方 Pi 扩展的沙箱与联网审批，不进入 UI 插件或宿主加载器。
  - 上限：2 万文件、256 MiB、git 120 秒超时；符号链接必须指向包内文件；git 依赖用 `--ignore-scripts --omit=dev --omit=peer` 安装，依赖目录不计入内容哈希（以提交 SHA 为准）。
- 安装记录保存包名、版本、来源、integrity、host API 范围和构建时间；不写入凭据、会话正文或结果目录。
- `check:plugin-api` 增加“外部仓库构建产物可被宿主发现”的真实 tarball 门禁。

### H2：能力注册与兼容性

- 从 manifest 生成 capability registry：能力 ID、贡献类型、工具/命令、所需权限、网络/写入副作用、最小 host/API/Pi 版本。
- 不兼容、缺资源、integrity 不匹配或被禁用的插件保持 `disabled`/`incompatible`，不会部分加载。
- 公开 API 仍只从 `@gyoungwe/plugin-api` 和 `window.pi` 暴露；renderer 不直接 import Pi 包。

### H3：分层热插拔管理器

- UI 层提供启用/禁用/重载按钮和状态回执，显示版本、来源、integrity、最后一次失败原因。
- worker 层实现 `prepareUnload → drain → dispose → load → healthCheck` 生命周期；超时则隔离旧实例并回滚。
- Pi 扩展安装后只对新会话生效；会话卡片明确显示“当前会话版本”和“下一会话版本”。
- main/preload 变更只显示“重启应用”，不伪装成已热加载。

### H4：失败恢复与回滚

- 每个插件至少保留当前版本和上一份已验证版本；切换采用临时目录、校验、原子 rename。
- 新版本健康检查失败、工具冲突、worker 初始化失败或 UI contribution 崩溃时自动回滚，并写入无正文错误回执。
- 回滚不改变任务授权、证据 capsule、provenance 或外部连接器的写入状态；进行中的任务进入 `needs-review` 或 `unknown`，不继续猜测。

### H5：可观测性和用户界面

- 在“技能与连接”页增加插件来源、版本、能力、生命周期状态、重载范围和失败原因。
- 事件流记录 `staged / verified / enabled / disabled / drained / reloaded / rolled_back`，与 trace/审阅页关联。
- 健康检查只在真实安装包、真实启动会话或真实 worker 生命周期产生证据时标记 PASS；loader-only、fixture-only 和开发版截图仍不是最终 PASS。

### H6：发布与持续验收

- `drone-plugins` push/PR 必须先 build 再 check；发布前执行 registry tarball、Pi 1.1.0/latest、安装/卸载/冲突负例和 manifest 完整性回归。
- Drone 宿主 CI 在绑定的插件仓库上运行显式 contract/package checks，外部 checkout 不参与宿主 lint。
- Desktop 产物验收覆盖 UI 启停、worker 重载、Pi 下一会话生效和失败回滚；跨平台 release 继续采用无证书构建策略。
- Protocols.io 保持只读，B8 云端协作保持暂缓；本计划不新增安全门或强制签名证书。

## 完成定义

只有 H1–H6 的证据都来自真实安装包、真实宿主会话或真实 worker 生命周期，才关闭“插件热插拔”门槛。实现顺序按 H1 → H2 → H3 → H4 → H5 → H6，每阶段单独记录回执和回滚路径；任何层无法安全重载时，界面必须显示实际生效时机（下一会话或重启应用）。

## 2026-10-20 现状矩阵

| 阶段 | 状态 | 证据 | 缺口 |
| --- | --- | --- | --- |
| H1 产物与安装边界 | **PASS（包级）** | `check:plugin-api`、公开 registry tarball、干净 prefix 安装/卸载和 Desktop 发现检查通过。 | 仍需在正式包里回读安装记录的 integrity/来源字段。 |
| H2 能力注册与兼容性 | **PASS（包级）** | manifest、Pi/Host 兼容矩阵和 Drone package metadata 已通过；不兼容状态不会进入工具加载。 | 失败安装的正式包 UI 回读尚未补齐。 |
| H3 分层管理器 | **PARTIAL** | UI plugin manager 真实启用/禁用/重载；Pi 包可由宿主安装并触发非流式会话 reload。 | worker 生命周期和“当前/下一会话版本”没有统一状态模型；当前 reload 行为与本计划的下一会话语义冲突。 |
| H4 失败恢复与回滚 | **NOT_RUN** | 仅有 UI manifest/build 失败时保留旧产物的单测/代码路径。 | 没有真实坏包或 worker 初始化失败的 staging→回滚→错误回执安装包证据。 |
| H5 可观测性 | **PARTIAL** | 页面显示版本、来源、能力、状态和失败文本。 | `staged/verified/drained/reloaded/rolled_back` 事件尚未进入统一 trace/详情抽屉。 |
| H6 发布与持续验收 | **PARTIAL** | `drone-plugins` push/PR CI、registry tarball、Pi 1.1.0/latest 和 macOS 包门禁已通过。 | 官方/Drone 包完整更新/卸载、MCP 真实 server、worker 回滚和深色对照仍未完成；因此整体热插拔门槛不能标 PASS。 |
