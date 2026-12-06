# 半迁移胶水退役计划（已归档）

> **状态：已归档（`v0.37.0`）**。原计划基于 `origin/main@927d3d0f` 拟定的全部胶水退役步骤均已落地：
>
> 1. 旧 `packages/shared/src/ipc.ts` 已清空退役，全部 IPC 契约归口 `packages/shared/src/host-api/<domain>.ts`；
> 2. 冻结子包 `packages/{inquiry,discovery,research,extensions}` 及托管过渡层已全部迁出至纯 Pi 扩展仓 `Gyoungwe/drone-pi-extensions` 并整包退役；
> 3. 防膨胀与结构守卫已由 `scripts/check-bloat.mjs`、`scripts/check-structure.mjs`、`scripts/check-architecture.mjs`、`.githooks/pre-commit` 及双引擎 Stop 钩子（`.agents/hooks.json` / `.claude/settings.json`）持续执行。
>
> 当前架构索引与活文档入口见 [INDEX.md](INDEX.md) 与 [PI-INJECTION.md](PI-INJECTION.md)。
