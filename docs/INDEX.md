# Drone 项目索引（v0.39.0）

> 改代码前先读本索引与 [AGENTS.md](../AGENTS.md)、[PITFALLS.md](PITFALLS.md)。本页记录 `v0.39.0` 的真实架构、工作区边界、内置扩展、核心文档与常用门禁命令。

---

## 1. 当前版本与架构基线

- **版本**：`v0.39.0`（历史发版说明见 `docs/releases/`）
- **Pi SDK 基线**：`@earendil-works/pi-coding-agent` `1.12.0`（原生 `tool_search`、Pi-native MCP、`registerPendingNamespace`、`ModelRuntime.dispose()`）
- **不隔离原生 Pi**：与 Pi CLI 共用 `~/.pi/agent`；Drone 私有状态只放 `~/.pi/agent/drone/`；开发态数据隔离到 `~/.pi/agent-dev/`（见 `packages/desktop/src/main/dev-agent-dir.ts`）
- **核心理念**：**除了前端，其他都是扩展包。** 领域能力以纯 Pi extension 形式发布于 `Gyoungwe/drone-pi-extensions`，经 `packages/desktop/extension-packages/extensions.lock.json` 锁版并随 App 内置、同进程运行；科研编排与路由由 `packages/harness`（`@gyoungwe/drone-harness`）承担；宿主只保留界面、跨会话进程管理、装载控制、项目信任、系统凭据保管（`safeStorage`）与桌面壳能力。完整约定见 [PI-INJECTION.md](PI-INJECTION.md)。

---

## 2. Workspace 结构（6 个包）

| Workspace | 包名 | 职责与核心目录 |
|---|---|---|
| `packages/shared` | `@drone/shared` | 跨进程契约、TypeBox schema、IPC 域定义与共享纯逻辑：`packages/shared/src/host-api/`（所有新 IPC 域，如 `app.ts`、`bots.ts`、`compute.ts`、`handoffs.ts`、`items.ts`、`mcp.ts`、`memory.ts`、`packages.ts`、`permissions.ts`、`sessions.ts`、`settings.ts`）、`packages/shared/src/transcript/run-inspector.ts`、`packages/shared/src/research-skill-sources.json` |
| `packages/backend` | `@drone/backend` | 宿主后端服务与 Pi 会话引擎：`packages/backend/src/session-engine/sdk.ts`（唯一允许直接持有 Pi SDK 运行时值的边界）、`packages/backend/src/services/session-construction.ts`、`packages/backend/src/extensions/pdf-render-bridge.ts`（`pi-research:render-pdf-pages` 宿主 PDF 页面渲染桥）、`packages/backend/src/session-engine/mcp-config.ts`、`packages/backend/src/bots/`、`packages/backend/src/handoffs/`、`packages/backend/src/services/memory-user-port.ts`（pi-core 文件记忆）、`packages/backend/src/nsh-host/handlers/task-assistance.ts`（可选 pi-fastbrain 的模式和凭据状态）、`packages/backend/src/institutional/status.ts`、`packages/backend/src/zotero/service.ts`、`packages/backend/src/packages/` |
| `packages/compute` | `@drone/compute` | 远程/容器计算抽象层（仅依赖 `@drone/shared` 与 Node，IO 由组合根注入）；文档见 [compute.md](compute.md) 与 [compute-b3.md](compute-b3.md) |
| `packages/contracts` | `@gyoungwe/drone-contracts` | 宿主和科研 harness 共用的公开协议。根入口含事件、领域目录和技能校验，`/permissions` 提供权限规则与类型。无运行时依赖，不注册 Pi 扩展。 |
| `packages/harness` | `@gyoungwe/drone-harness` | 可独立安装的科研 Pi 包。宿主通过 Pi 加载，资源简介和权限求值经独立事件总线请求。`packages/harness/src/index.ts`、`packages/contracts/src/router/domains.ts`（15 领域能力路由）、`packages/harness/src/deliver-files/review-gate.ts`（交付前独立 Review 验签门禁）、`packages/harness/src/permissions/`、`packages/harness/agents/`（5 个内置 Bot：`main.md`、`literature.md`、`knowledge.md`、`analysis.md`、`review.md`）、`packages/harness/skills/`（16 个常驻/工作流 skill） |
| `packages/desktop` | `@drone/desktop` | Electron 主进程、CJS preload 与统一 V2 Workbench 渲染层：`packages/desktop/src/main/ipc/`、`packages/desktop/src/renderer/src/v2/AppV2.tsx`、`packages/desktop/src/renderer/src/v2/INTERFACES.md`、`packages/desktop/electron-builder.yml` |

---

## 3. 随 App 内置的 10 个纯 Pi 扩展

锁文件位于 `packages/desktop/extension-packages/extensions.lock.json`，由 `scripts/stage-extension-packages.mjs` 按 SHA-256 验签并 stage 到 `packages/desktop/extension-packages/`：

| 扩展包 | 锁定版本 | 职责定位 |
|---|---|---|
| `@gyoungwe/pi-core` | `1.3.0` | 项目及全局记忆、状态与基础工具。完整入口负责项目目标、记忆观测与提案。旧库导入见 [Pi 注入约定](PI-INJECTION.md) |
| `@gyoungwe/pi-bots` | `0.2.0` | Bot B1–B4 名册、同行委派、独立 Review Bot 与签名 Handoff |
| `@gyoungwe/pi-lab-tools` | `0.4.0` | 实验与通用科研辅助工具。内含 Antigravity 的 `agy.provider.mjs`，由 `session-engine/provider-entries.ts` 在首次会话前统一装载 |
| `@gyoungwe/pi-studio` | `0.2.3` | 能力发现、安全导入、技能沉淀与产物确定性校验（`studio_check`/`studio_verify`/`studio_import`/`studio_distill_skill`） |
| `@gyoungwe/pi-knowledge` | `1.3.1` | 本地知识库、Vault 读写与 WebDAV 同步 |
| `@gyoungwe/pi-research` | `1.1.5` | 文献检索、Zotero 写入与对账 |
| `@gyoungwe/pi-inquiry` | `1.1.4` | 研究问题拆解与证据综合 |
| `@gyoungwe/pi-discovery` | `1.1.2` | 文献雷达与发现流 |
| `@gyoungwe/pi-analysis` | `1.1.3` | 数据分析编排与实验复现 |
| `@gyoungwe/pi-evidence` | `1.2.2` | 证据卡与审稿可追溯链路 |

---

可选扩展 `@gyoungwe/pi-fastbrain` 提供本地 Laya 与 Jev 任务辅助。默认关闭，使用包的 `/config` 读写模式和密钥状态，模型及 ORT 不随桌面包分发。

## 4. V2 Workbench 界面与设计规范

V1 界面与托管 UI 插件已彻底退役，当前统一使用 **Quiet Monochrome Research Workbench v2**：

- **入口与模板登记**：`packages/desktop/src/renderer/src/v2/AppV2.tsx`、`packages/desktop/src/renderer/src/v2/README.md`、`packages/desktop/src/renderer/src/v2/INTERFACES.md`
- **核心视图**：
  - 首页与对话流：`packages/desktop/src/renderer/src/v2/blocks/HomeBlock.tsx`
  - 知识与记忆：`packages/desktop/src/renderer/src/v2/knowledge/KnowledgeMemoryView.tsx`、`packages/desktop/src/renderer/src/v2/knowledge/use-memory-layer.ts`
  - 技能与连接：`packages/desktop/src/renderer/src/v2/skills/SkillsView.tsx`、`packages/desktop/src/renderer/src/v2/skills/use-skills-data.ts`
  - 计算主机：`packages/desktop/src/renderer/src/v2/hosts/HostsView.tsx`
- **视觉与启动规范**：[design/visual-language.md](design/visual-language.md)、[design/splash.md](design/splash.md)、`packages/desktop/src/renderer/src/styles/drone-tokens.css`

---

## 5. 核心文档导航

### 架构、红线与协作
- [PI-INJECTION.md](PI-INJECTION.md) — Pi 1.9.0 注入约定与四条原生通道（`details`、`appendEntry`、`ctx.ui`、`pi.events`）
- [PITFALLS.md](PITFALLS.md) — 当前高频坑点与索引（历史分卷见 `docs/pitfalls/`）
- [glue-retirement-plan.md](glue-retirement-plan.md) — 旧胶水代码退役计划（已归档）
- [extension-hooks.md](extension-hooks.md) — 扩展生命周期 hook 与宿主事件约定
- [capability-governance.md](capability-governance.md) — 能力分级与治理规则
- [distribution-parity.md](distribution-parity.md) — 打包分发能力边界
- [code-signing-policy.md](code-signing-policy.md) — 开源代码签名策略声明（SignPath Foundation）与 0 元分发激活清单

### 权限、任务授权与凭据
- [task-authorization.md](task-authorization.md) — 一次任务授权闭环与权限边界
- [task-ask-authorization.md](task-ask-authorization.md) — 交互式授权提问卡片规范
- [permissions-settings.md](permissions-settings.md) — 权限设置与作用域说明
- [superpowers/specs/2026-10-29-host-task-grant-design.md](superpowers/specs/2026-10-29-host-task-grant-design.md) — 宿主任务授权 grant 设计
- [superpowers/specs/2026-11-05-task-acceptance-role-design.md](superpowers/specs/2026-11-05-task-acceptance-role-design.md) — 任务验收角色边界设计
- [superpowers/specs/2026-11-06-plugin-credentials-design.md](superpowers/specs/2026-11-06-plugin-credentials-design.md) — 宿主凭据保管（`safeStorage`）请求应答设计

### 科研工作流、连接器与计算
- [zotero-literature.md](zotero-literature.md) — Zotero 读写、Pi 1.8 原生 MCP 配置与对账
- [institutional-access.md](institutional-access.md) — 机构文献访问（EZproxy / Shibboleth）
- [paper2agent.md](paper2agent.md) — Paper2Agent MCP 示例与证据边界
- [research-skill-packs.md](research-skill-packs.md) — 5 个内置上游科研技能源（Nature / Scientific / Anthropic Office / OpenAI Bio / bioSkills）及可选 ARS 许可边界
- [compute.md](compute.md) / [compute-b3.md](compute-b3.md) — 远程计算与生信 B3 流水线
- [ssh-agent-access.md](ssh-agent-access.md) — SSH Agent 转发与安全边界
- [topic-memory.md](topic-memory.md) — 课题记忆与溯源
- [automatic-review.md](automatic-review.md) / [wiki-model-review.md](wiki-model-review.md) — 自动复核与模型辅助 Wiki 评审
- [example-tasks.md](example-tasks.md) / [usage-and-delivery-feedback.md](usage-and-delivery-feedback.md) — 示例任务与交付反馈

### 开发调试、评估与发布
- [tencil-dev.md](tencil-dev.md) — Tencil 本地只读调试指引
- [releases/v0.39.0.md](releases/v0.39.0.md) — 当前版本发版说明（全部历史版本见 `docs/releases/`）
- 生信开发评测位于 `scripts/academic-eval/bio-eval/`。用 `npm run eval:bio -- --mode deterministic --suite smoke18` 离线验证，发布时由 `node scripts/check-research-packaging.cjs` 检查评测文件未混入 harness。
- [evals/pdf-parsing-2026-10-22.md](evals/pdf-parsing-2026-10-22.md) — 本地 PDF 解析评估基线（数据位于 `docs/evals/` 与 `fixtures/`）

---

## 6. 常用命令与验收门禁

```bash
# 安装与扩展包 staging
npm ci
npm run stage:extension-packages

# 开发与构建
npm run dev
npm run build
npm run check:desktop-artifact

# 静态检查、架构门禁与测试
npm run lint
npm run typecheck
npm run check:arch
node scripts/smoke-harness-install.mjs  # 工作区外同装 contracts 和 harness，原生 Pi 加载扩展与服务入口
npm run test:arch
npm test
node scripts/check-bloat.mjs
```

核心门禁脚本位于 `scripts/`：
- `scripts/check-architecture.mjs` — R1–R7 架构边界检查
- `scripts/check-bloat.mjs` — 防膨胀检查（单文件预算、新文档 ≤12 KiB、业务净减）
- `scripts/check-zero-domain.mjs` — 零领域宿主棘轮（基线：`scripts/fixtures/zero-domain-baseline.json`）
- `scripts/check-host-domain-dependencies.mjs` / `scripts/check-host-independence.mjs` — 宿主依赖与独立性门禁
- `scripts/check-skills.mjs` — Skill 工具名、领域 ID 与相对链接静态检查
- `scripts/check-local-desktop-artifact.mjs` — 本地桌面构建产物与契约确定性校验
- `scripts/check-native-plugin-boundary.mjs` — 原生扩展静态边界清单
- `.claude/hooks/stop-check.mjs`（`.claude/settings.json` 与 `.agents/hooks.json` 双引擎对齐） — 本地开发防膨胀与静态检查 Stop 钩子
