# P7 正式安装包验收（macOS arm64，2026-11-30）

本页记录 T637 在本机未签名安装包上的 P7 实测。只有真实安装包运行的结果才标 PASS；没跑或没过的项照实列出。原始回执、截图和日志在本机 `.local/acceptance/p7-packaged-acceptance-2026-11-29/attempt6/`（不入库）。验收口径按负责人 2026-11-30 的变更（T646 后的 A2、A3a）。

## 两个安装包

| 包 | 取码 | 版本 | `app.asar` SHA-256 |
| --- | --- | --- | --- |
| Candidate | `154e5fbd`（含 T638、T643、T646、T649） | 0.33.4 | `8126765bbc61bc9a42a8936717de86f460c6ed9c0e465873afd65abc7992f2be` |
| Previous | `044dab5d` + `--config.extraMetadata.version=0.33.3` | 0.33.3 | `d864839e3daa850be444932ee622abf6308ea6d5b229f3556923bc023ff9e9a1` |

- 构建：`CSC_IDENTITY_AUTO_DISCOVERY=false electron-builder --mac dmg zip --arm64 --publish never`。Candidate DMG `a5b3b60f…`、zip `25fb5049…`。未签名、未公证，不发版、不打 tag。
- `check-local-desktop-artifact.mjs --strict` pass 16 / fail 0；`check-release-artifacts.mjs --version 0.33.4 --allow-unsigned` PASS。
- A1、A2、A3b 都用同一个 Candidate。预设副本只在 asar 外的 `Contents/Resources/bundled-preset` 放入已核验的 `research-suite@0.4.0`，asar 不变。

## 宿主修复在安装包内的复测

| 修复 | 结果 |
| --- | --- |
| T643 一次退出请求即退出 | 两次一次 SIGTERM，185 ms / 176 ms 后 ESRCH，日志到 `app will-quit` |
| T643 已安装 desktopRuntime 插件激活 | 本地 fixture 安装后经原生 sheet 允许即激活，没有 ledger 报错 |
| T649 安装期不再打开资源 | asar 内无 `probeResource`；资源首次打开失败的 `[plugin-resources] Plugin resource failed to start` 日志在包内 |
| T646 销毁失败后一次退出 | 4/4：日志 `Plugin runtime disposal failed; quitting anyway {"plugin":"<id>"}`，后接原始错误，不再出现 `"error":{}`，然后 `will-quit` |
| T646 同次运行内再启用 | 2/2 被拒（`Plugin runtime disposal failed`），无 sheet、无 worker |
| T646 重启后再启用 | 2/2 拉起新 worker |

## P7-A1 零领域首启、发布插件、随包预设

| 项 | 结果 |
| --- | --- |
| `check-packaged-desktop.mjs`（零领域宿主契约） | PASS |
| A1a 零领域首启、GUI composer 经 loopback SSE 完成一轮、JSONL 落盘、Cmd+Q 后 ESRCH | PASS |
| A1b 已发布 `@gyoungwe/pi-evidence@0.2.0` 安装与卸载 | PASS |
| A1b pi-knowledge 原生 sheet 拒绝一次 → 安装失败并回滚，无 worker | PASS |
| A1b pi-knowledge 允许 → 两个目录面板授权隔离目录 → 安装 `succeeded`（staged/verified/enabled） | PASS |
| A1b 隔离 worker：PPID = Drone，`plugin-runtime/node --permission`，`--allow-fs-read` 只给插件目录 | PASS |
| A1b 绑定隔离知识库后首次使用：index 资源 worker 起来，overview 等到「索引已就绪」（只记了布尔值；搜索后留存的页面与截图显示「正在建立索引」），搜索命中测试笔记 | PASS |
| A1b 停用：插件 worker 与 index 资源 worker 都 ESRCH；两个包卸载后配置与目录清零；一次 Cmd+Q 后 ESRCH | PASS |
| A1c 随包预设首启安装、卸载、二次启动不回装，两次退出 ESRCH | PASS |

A1b：目录面板经负责人许可用前台接管处理（前往文件夹 → `/tmp/drone-p7-grants/` 下的隔离目录，只有面板「位置」正是该目录时才确认）。T649 去掉了安装期由宿主打开资源的探测，安装时只出现一个约 50 ms 的探测 worker。pi-knowledge 0.3.1 没有绑定编辑入口，所以验收脚本按插件自己的 `binding.json` 格式，把激活时授权的状态目录绑定到授权的文本目录（内含一条测试笔记）。打开知识库页时 index 资源第一次创建，没有 `[plugin-resources]` 告警。

已发布插件的两项（A1b、A3b pi-research）是在「驱动代理替应用加 gh 登录身份」的条件下通过的：本机出口的匿名 GitHub 额度长期被占满。驱动起了一个本机 TLS 终止代理，用一次性 CA，只通过环境变量让隔离 Drone 进程信任它，只给 `api.github.com` / `github.com` 加 `Authorization`；宿主自己的主机白名单、重定向和 SHA-256 校验不变。不依赖 GitHub 的对照：把同一 0.3.1 tarball 改名后走 loopback registry，A1b 同样 8/8 通过。

## P7-A2 销毁失败路径（每个 fixture 两次启动）

| 项 | throw | hang |
| --- | --- | --- |
| 激活：worker PPID = Drone，`plugin-runtime/node --permission` | PASS | PASS |
| 停用：IPC 报 `Plugin runtime disposal failed`，worker ESRCH | PASS（7 ms） | PASS（515 ms，500 ms 预算） |
| 同次运行内再启用：报错、无 sheet、无 worker | PASS | PASS |
| 一次 Cmd+Q 退出，日志带插件与原始错误，无残留子进程 | PASS | PASS |
| 重启后再启用：新 worker，pid ≠ 旧 pid | PASS | PASS |
| 不先停用直接一次 Cmd+Q：worker ESRCH、日志带原因、`will-quit` | PASS | PASS（约 508 ms 后记 `did not settle shutdown within 500ms`） |

## P7-A3 升级与回滚

| 项 | 结果 |
| --- | --- |
| A3a 0.33.3 写入会话 #1（用户消息落盘） | PASS |
| A3a 0.33.4 列出并打开会话 #1，新建会话 #2 并回复，退出 ESRCH | PASS |
| A3a 回滚 0.33.3：两条会话都可读，0.33.4 写的回复可见 | PASS |
| A3a 步骤 1 的 0.33.3 回复（60 s 内没有）、步骤 3 的 0.33.3 退出（一次 SIGTERM 后 20 s 仍存活） | 已知前序包缺陷，记录不判（步骤 1 的 0.33.3 退出这次一次就退出，判 PASS） |
| A3b `--lifecycle-fixture`：install → upgrade（`next-session`）→ rollback → remove → restore → remove | PASS |
| A3b 已发布 `@gyoungwe/pi-research` 0.4.1 → 0.4.0 → 0.4.1 → 0.4.0 → remove（每次激活的只读数据目录面板都授权到隔离目录；经驱动代理加登录身份） | PASS |

前序包 044dab5d 早于 T638/T643：裸 profile 不出窗口（T638），因此带预设运行；聊天回复被 SDK 边界压掉（T643-B）；退出挂起（T643-A）。按新口径，这些只记录、不判定。

## 环境与边界

- 原生 sheet 用 Orca Computer Use 按 AX 读写；目录面板需要前台输入，经负责人许可后使用 `--restore-window`。
- 产品层面的发现：宿主安装 `@gyoungwe/*` 只能匿名访问 GitHub Releases（每小时 60 次，按出口共享）。上一轮实测一次启动加一次安装最多约 29 次，共享出口下用户可能长时间装不上自家插件。Orca 拒发后台 Cmd+Q 时，改发一次 SIGTERM，回执里注明。
- 已知、未修的现象：装过包后退出时关闭插件文件监视较慢（A1b 约 4 s、A1c 首次 11.3 s；评审复跑 A2 时有一次 14.3 s），都是一次请求即退出；目录面板开着时退出请求会等面板关闭（本轮面板都在退出前答完，没有复测）；A2 每次退出在 `will-quit` 前还会再记一条 `Plugin runtime window cleanup failed`。
- [执行计划](native-plugin-implementation-plan.md)保留的四项外部验收（含其他平台真实桌面）不在本轮范围。

## 插件版本更新（T654，2026-11-30，未重跑）

以上全部结果取自 Candidate `154e5fbd` 与当时的插件 Release：随包预设 `research-suite@0.4.0`，A1b 装到 `pi-knowledge@0.3.1`，A3b 为 `pi-research` 0.4.1 ↔ 0.4.0。上文不随本节改动。

自 T654 起，`scripts/check-p7-packaged-acceptance.mjs` 里钉的版本改为插件仓 `fcd83841`（plugin-api 3.0.0）的新 Release：

| 包 | 旧 | 新 | 新资产 SHA-256 |
| --- | --- | --- | --- |
| `@gyoungwe/research-suite`（随包预设，tag `research-suite-v0.5.0`） | 0.4.0 | 0.5.0 | `cfa2f24def680792937ebcb7d0e685df7ec8aa53155392f83f101be943bfcf7a` |
| `@gyoungwe/pi-knowledge`（A1b 装最高正式版；脚本只改注释） | 0.3.1 | 0.4.0 | `eab12de963d8f2d971eb92eaac69ed08dea125a71882db70dcaf9880fb34539b` |

- pi-knowledge 0.4.0 与 0.3.1 的 `src/core/config.ts`（`binding.json` 读写与校验）blob 相同，界面仍只显示 `bindingEditingUnavailable`，所以 A1b 按插件格式写 `binding.json` 的做法不变。
- `pi-research` 未重发，A3b 的 0.4.1 ↔ 0.4.0 不变。
- 脚本运行时从 `--releases` 目录读取 tarball 并现算 SHA-256，没有写死哈希；下次验收前须先按上表核对放入的资产。
- **尚未**在主干构建的安装包上用新版本重跑本验收，上表新版本没有任何 PASS 证据。

## 不再钉插件版本（T681，2026-12-01，未重跑）

宿主装 `@gyoungwe/*` 时按版本从高到低取本宿主能运行的第一个正式版（包内 `dependencies["@gyoungwe/plugin-api"]` 的 Release 地址版本须与宿主同主版本、次版本不高于宿主，读不出按不兼容；再看 `drone.pluginApi`、`pi.minHostVersion`、`hosts`；最多下载校验 5 个候选，被拒的不进 release-cache），Release 列表跟随 GitHub 分页（最多 10 页，超出时报错写明）。依赖 plugin-api 2.x 的旧版（如 pi-research 0.4.x）在 3.x 宿主上会被拒，`--rollback-to` 须选依赖同主版本的旧版。脚本相应改为：

- 随包预设：先让 Candidate 在隔离目录里装 `@gyoungwe/research-suite`，用宿主校验过的 release-cache 包作预设；`--releases` 选项删除。
- A1b、A3b 与预设的每次安装都在报告 `installed[]` 里记下实际版本、release-cache 包路径和现算 SHA-256；`presetApp`/`previous` 带 `preset` 版本与哈希。
- A3b 回滚目标改为显式 `--rollback-to=<较旧的 pi-research 正式版>`；不给时该步记 BLOCKED，步骤名按回执里的实际版本生成。
- 上一节的版本表只是 T654 的历史记录；**尚未**用新脚本在安装包上重跑，没有 PASS 证据。
