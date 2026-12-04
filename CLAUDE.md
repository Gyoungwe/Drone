@AGENTS.md

## Claude Code 接手说明

## 沟通要求

1.直接用中文和我沟通

2.我在这个worktree工作时，设计完直接重启让我看

- 重启开发版：停掉旧的 `electron-vite dev` 后，在 `packages/desktop` 用 `DRONE_TENCIL_MARKS=<marks 目录> nohup npm run dev:v2:tencil -- --remoteDebuggingPort 9333 > /tmp/drone-v2-dev.log 2>&1 &` 拉起；用 `playwright-cli attach --cdp=http://127.0.0.1:9333 --session=drone` 截图核对后再汇报。窗口在后台时页面 `visibilityState=hidden`，逐帧动画暂停，截动画前先把窗口切到前台。
- 设计规范与接口登记见 AGENTS.md「设计要求」（`docs/design/visual-language.md`、`v2/INTERFACES.md`）。前端 UI 开发（`packages/desktop/src/renderer/**`）**必须先用 `DISABLE_TELEMETRY=1 modern-web-guidance search "<query>"` + `retrieve "<id>"` 查找 Chromium 150 原生方案，改完对照指南做静态/类型验证并提供改前 vs 改后实机对比截图**（截完立即退出开发版）。

- 进度：以 [P0–P7 计划](docs/pluginization/native-plugin-implementation-plan.md)的“当前阶段状态”和“当前未完成项”为准。P4 已完成（见 `docs/handoff-2026-10-29-p4.md` 顶部）；P5 运行时接线看 `docs/pluginization/p5-runtime-wiring.md`。不要按旧交接文档里的“下一步”开工。
- 扩展仓库在 `../drone-pi-extensions`（Gyoungwe/drone-pi-extensions 的主 checkout）。宿主取包只认 v2 `plugins.lock.json` 锁定的 Release 源 commit 与资产 SHA-256：扩展先合入并发布验证 Release，再单独开 PR 同步宿主锁、manifest URL 和 npm lock；默认不重建源码，开发须显式 `--worktree`。
- 本仓 hooks：`.claude/hooks/stop-check.mjs`（防膨胀 + 差异 lint/结构/typecheck）与 `.claude/hooks/modern-web-guidance-hook.mjs`（同时挂在 `.agents/hooks.json` 与 `.claude/settings.json`：`SessionStart` 12h 自动更新 `modern-web-guidance` CLI/Skill，以及改 UI 前确认已检索指南 + `Stop` 自动验证）。权限红线、检查命令输出阶梯和按路径注入规则由 Jev 插件提供（`jev@drone-development`，用户级安装，Drone 规则包按 `package.json` 名称自动启用）；被折叠的完整输出用插件的 `jev.mjs show <id> --grep '<regex>'` 取回。
- 授权：CI（macOS/Linux）全绿后可以合并 PR 到 main；Windows job 在 main 上本来就失败，可忽略。
- GitHub：`gh` 的 GraphQL 在部分环境会 403，失败时改用 REST（`gh api repos/Gyoungwe/<repo>/pulls ...`）。
- 网络：npm 要走代理（绕过 no_proxy）；Node 的 fetch 需设置 `NODE_USE_ENV_PROXY=1`。
- 受管插件：能力调用都在 hook/工具/命令内 `await`；SDK 运行期间不 `session.notify`，状态卡等 `agent_settled`。插件单元测试的假宿主要模拟这两条（`docs/PITFALLS.md`）。
