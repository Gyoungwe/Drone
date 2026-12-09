<p align="center">
  <img src="packages/desktop/build/icons/512x512.png" alt="Drone logo" width="112">
</p>
<h1 align="center">Drone</h1>
<p align="center">
  基于 <a href="https://www.npmjs.com/package/@earendil-works/pi-coding-agent">Pi 1.7.0</a> 的桌面端自主科研工作台：与原生 Pi 共用 <code>~/.pi/agent</code>，纯 Pi 扩展驱动，支持 Bot 编排与一次范围授权执行到交付。
</p>
<p align="center">
  <a href="docs/releases/v0.35.0.md"><img src="https://img.shields.io/badge/release-v0.35.0-111111?style=flat-square" alt="Release v0.35.0"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Gyoungwe/Drone?style=flat-square" alt="License MIT"></a>
  <a href="https://github.com/Gyoungwe/Drone/releases"><img src="https://img.shields.io/github/downloads/Gyoungwe/Drone/total?style=flat-square" alt="Downloads"></a>
  <a href="https://github.com/Gyoungwe/Drone/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Gyoungwe/Drone/ci.yml?style=flat-square" alt="CI"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24.0-339933?logo=nodedotjs&style=flat-square" alt="Node >=24.0">
  <img src="https://img.shields.io/badge/platform-macOS%2013%2B%20(arm64%20%2F%20x64)-0a66c2?style=flat-square" alt="macOS 13+ (arm64 / x64)">
</p>
<p align="center">
  <a href="README.md">English</a> | <a href="README.zh.md">简体中文</a>
</p>

---

## 界面一览（Workbench V2）

Drone `v0.35.0` 全面采用 **Quiet Monochrome Research Workbench v2** 统一桌面界面——去框化细线排版、课题级会话导航、Bot 能力分配矩阵与实时执行检查器。

| **V2 主工作台 —— 课题会话、研究计划与右侧执行追踪** |
| :---: |
| ![Drone V2 主工作台](.github/assets/v2-workbench.png) |

| **技能、连接器与 Bot 能力分配** | **模型提供商与共享 `~/.pi/agent` 设置** |
| :---: | :---: |
| ![Drone V2 技能与扩展分配](.github/assets/v2-bots-extensions.png) | ![Drone V2 设置与模型提供商](.github/assets/v2-settings.png) |

---

## 核心能力

### 1. 原生 Pi 1.7.0 与共享 `~/.pi/agent`

Drone 在 Electron 主进程中直接内嵌官方 `@earendil-works/pi-coding-agent`（`1.7.0`）与 `@earendil-works/pi-ai`（`1.7.0`），不与原生 Pi CLI 隔离：

- **共享运行态** —— `~/.pi/agent` 下的会话、OAuth/API 凭据、模型配置与第三方 TypeScript 扩展在 Drone 与 Pi CLI 间直接互通；Drone 私有文件严格隔离在 `~/.pi/agent/drone/`。
- **Pi 原生工具与 MCP** —— 启用原生 `tool_search` 与 Pi-native MCP 运行时接线（`MCP_RUNTIME_KIND = "pi-native"`），加载项目级资源前弹出两阶段项目信任确认。

### 2. 纯 Pi 扩展 + `@gyoungwe/drone-harness`

本仓库发布桌面端界面、宿主能力（凭据保管、权限门、任务授权、计算作业、存储登记、Bot 子会话）以及随 App 内置的科研 harness [`packages/harness/`](packages/harness/)。所有领域能力均为纯 Pi 扩展，由 [Gyoungwe/drone-pi-extensions](https://github.com/Gyoungwe/drone-pi-extensions) 独立发布，也可直接装入普通 Pi CLI 单独使用。

随 App 通过 [`packages/desktop/extension-packages/extensions.lock.json`](packages/desktop/extension-packages/extensions.lock.json) 锁定内置的 9 个官方扩展包：

| 扩展包 | 版本 | 领域职责 |
| --- | --- | --- |
| [`@gyoungwe/pi-core`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.1.1` | 通用任务生命周期、回复语言同步与核心宿主协议辅助 |
| [`@gyoungwe/pi-bots`](https://github.com/Gyoungwe/drone-pi-extensions) | `0.1.1` | Bot 名册定义、同行委派契约与签名 handoff 记录 |
| [`@gyoungwe/pi-lab-tools`](https://github.com/Gyoungwe/drone-pi-extensions) | `0.1.1` | 科研实验工具与本地工具编排 |
| [`@gyoungwe/pi-knowledge`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.0.2` | 本地知识库索引、笔记管理与 WebDAV 云同步 |
| [`@gyoungwe/pi-research`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.0.1` | 文献检索、`pi-research.searchModel` 路由与机构全文归档 |
| [`@gyoungwe/pi-inquiry`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.0.1` | 结构化研究立项、假说构建与调研循环 |
| [`@gyoungwe/pi-discovery`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.0.1` | 只读文献与数据集发现工作流 |
| [`@gyoungwe/pi-analysis`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.0.1` | 可复现数据分析执行与交付物生成 |
| [`@gyoungwe/pi-evidence`](https://github.com/Gyoungwe/drone-pi-extensions) | `1.0.1` | 论断-证据绑定、证据卡校验与审计追溯 |

### 3. Bot 编排与一次任务授权（B1–B4）

- **Bot 名册与同行委派** —— 管理内置（`main`、`literature`、`knowledge`、`analysis`、`review`）与自定义 Bot，具备防环/深度上限以及基于系统钥匙串的跨重启审批持久化。
- **独立 `review` Bot 隔离与签名 Handoff** —— 分析结果交付前必须经过独立的 `review` Bot 隔离复核与交付复核门禁，并留存签名 handoff 记录。
- **Items、SyncPanel 与记忆溯源** —— 宿主托管的 Items（`needs_you` 待拍板与 `waits` 等待项）、SyncPanel 父子链委派追踪、记忆条目来源溯源查询以及行内 Bot 提案卡。
- **一次范围授权，执行到交付** —— 授权绑定至涵盖任务目标、写入目录与验收标准的不可变合同哈希（详见 [`docs/task-authorization.md`](docs/task-authorization.md)）。

### 4. 科研工作流与桌面体验

- **项目空间与上下文管理** —— 支持课题级 `AGENTS.md`、实时上下文占比面板、自动上下文蒸发与 harness 内置科研技能包更新器。
- **合规机构文献访问** —— 在隔离会话（`persist:drone-institutional`）中一次登录 EZproxy / Shibboleth / CARSI / OpenAthens，自动识别并保存代理 URL 模板（详见 [`docs/institutional-access.md`](docs/institutional-access.md)）。
- **远程计算与本地知识库** —— 支持 SSH / Slurm 远程计算执行（[`packages/compute/`](packages/compute/)）与本地 Zotero / 知识库集成。

---

## `v0.35.0` macOS 实测性能与安全指标

基于 `v0.35.0` macOS arm64 打包实机验收数据（详见 [`docs/releases/v0.35.0.md`](docs/releases/v0.35.0.md)）：

| 指标 | 实测结果 |
| --- | --- |
| 冷启动至 V2 就绪 | **`1.58s`** |
| Node / 插件子进程数 | **`0`**（共 `4` 个 Electron 进程） |
| 内存占用（RSS） | 空闲 **`626 MB`** / 活跃 **`828 MB`** |
| 干净退出耗时 | **`62ms`** |
| 自动化测试规模 | **`491`** 个测试文件覆盖全仓与门禁 |
| 运行时安全加固 | 启用 Electron Fuses；主窗口导航限制与外链协议白名单（`http:` / `https:` / `mailto:`） |

---

## 安装与升级（`v0.35.0`）

前往 [GitHub Releases](https://github.com/Gyoungwe/Drone/releases) 下载 macOS 预编译安装包：

| 平台 | 安装包 / 压缩包 |
| --- | --- |
| macOS 13+（Apple Silicon） | `drone-mac-arm64.dmg` / `drone-mac-arm64.zip` |
| macOS 13+（Intel） | `drone-mac-x64.dmg` / `drone-mac-x64.zip` |

> **系统要求**：**macOS 13+**（Ventura 及以上；Electron 44+ 停止支持 macOS 12）。
> **macOS Homebrew 零摩擦安装与升级**：可执行 `brew tap Gyoungwe/drone && brew install --cask drone`（升级：`brew upgrade --cask drone`）。
> **macOS 首次启动说明**：当前发布包为 ad-hoc 签名（未公证）。若 Gatekeeper 拦截，可执行 `xattr -cr /Applications/Drone.app`（或在 **系统设置 → 隐私与安全性** 中允许打开）。应用内置更新检查，可及时提示新版本。
> **移动端伴侣（iPhone PWA 推送 & Android APK）**：在桌面端 **设置 › 手机互联** 扫码接入。iPhone（iOS 16.4+）通过 HTTPS（如 Tailscale `*.ts.net`）打开后点击 **分享 → 添加到主屏幕** 即可开启免过期原生 Web Push 推送；Android 可直接下载 [GitHub Releases](https://github.com/Gyoungwe/Drone/releases) 中的 `drone-android.apk`（支持开源 [Obtainium](https://obtainium.imranr.dev/) 自动追踪升级）。
> **Windows 与代码签名**：Windows 安装包支持本地源码构建，并已预接 SignPath Foundation 免费开源代码签名流水线（公开策略见 [`docs/code-signing-policy.md`](docs/code-signing-policy.md)）。

---

## 架构简图与快速开发

Drone 采用 5 个 workspace 的 npm monorepo，坚持严格信任边界（renderer 绝不直接导入 Pi SDK，仅经沙箱化 `window.pi` preload 桥通信；详见 [`docs/PI-INJECTION.md`](docs/PI-INJECTION.md)）。

```mermaid
flowchart LR
  Desktop["packages/desktop\nElectron 主进程 + Preload + V2 界面"] --> Shared["packages/shared\nhost-api 契约与 transcript 状态机"]
  Desktop --> Backend["packages/backend\nPi 1.7.0 SDK + Pi-native MCP + 宿主服务"]
  Backend --> Compute["packages/compute\nSSH / Slurm 与本地计算"]
  Backend --> Harness["packages/harness\n@gyoungwe/drone-harness"]
  Backend --> Ext["drone-pi-extensions\n9 个锁定纯 Pi 扩展\n(extensions.lock.json)"]
```

- [`packages/shared/`](packages/shared/) —— 跨进程 host-api 类型契约与共享消息状态机
- [`packages/backend/`](packages/backend/) —— 纯 Node 宿主服务与唯一的 Pi 1.7.0 SDK 运行时边界
- [`packages/compute/`](packages/compute/) —— 计算作业编排（本地、Docker、SSH/Slurm）
- [`packages/harness/`](packages/harness/) —— `@gyoungwe/drone-harness` 内置 Bot 角色、工作手册与交付复核门禁
- [`packages/desktop/`](packages/desktop/) —— Electron 主进程、CJS Preload 桥与 React 19 V2 界面

### 快速启动

前置要求：**Node.js >= 24.0**。

```bash
npm ci
npm run stage:extension-packages
npm run dev
```

常用校验命令：

```bash
npm run lint
npm run typecheck
npm run check:arch
npm test
```

完整源码导览、架构红线与常见坑位请查阅 [`docs/INDEX.md`](docs/INDEX.md)、[`docs/PI-INJECTION.md`](docs/PI-INJECTION.md)、[`docs/PITFALLS.md`](docs/PITFALLS.md) 与 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

---

## 第三方研究技能包与许可证

安装包原样捆绑三个 commit-pinned 上游技能包并附带各自许可证：[Nature Skills](https://github.com/Yuan1z0825/nature-skills)（Apache-2.0）、[Scientific Agent Skills](https://github.com/K-Dense-AI/scientific-agent-skills) 精选子集（MIT）与 [Academic Research Skills](https://github.com/Imbad0202/academic-research-skills) © Cheng-I Wu（[CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/)，仅限非商业使用，不在 Drone 的 MIT 许可范围内）。详情见 [`docs/research-skill-packs.md`](docs/research-skill-packs.md)。

Drone 是独立社区项目，与 Pi 团队（`earendil-works`）无隶属关系，基于 [MIT](LICENSE) 许可开源。
