# @gyoungwe/drone-contracts

宿主和科研 harness 共用的 TypeScript 协议包。根入口提供领域目录、技能来源与校验、消息主题、事件条目和配置格式。`/permissions` 提供权限类型、规则匹配与签名计算。仅使用 Node 内置模块，无运行时依赖或 Pi 注册。

与 `@gyoungwe/drone-harness` 一同分发。在仓库根目录执行 `npm pack -w packages/contracts -w packages/harness`，向原生 Pi 所在环境同时安装两个 tarball。只将 harness 注册为 Pi 包。执行 `node scripts/smoke-harness-install.mjs` 可验证工作区外安装、普通 Pi 入口和隔离的服务入口。
