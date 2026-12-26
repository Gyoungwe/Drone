# Drone 协作规则

## 设计理念

**除了前端，其他都是扩展包。** harness 就是往原生 Pi 里注入 prompt、每轮提醒、hook、skill 和工具的一组 Pi 包。宿主只留界面渲染，以及 Pi 扩展做不到的几件事：

1. 富界面：多题表单、卡片、面板、图片预览。扩展只交数据。
2. 跨会话的进程和界面：多会话并行、开新标签、定时任务、后台计算作业的进程管理。bot 的定义、派发和交接本身是扩展包，宿主只负责显示。
3. 装载控制：包的锁版、加载顺序、同名去重。
4. 项目信任弹窗（`resolveProjectTrust`）。
5. 系统级凭据保管（`safeStorage`、钥匙串），以请求应答的方式供给扩展。
6. 界面语言、窗口、系统通知、自动更新、安装包。

**不隔离原生 Pi。** Drone 和原生 Pi 共用 `~/.pi/agent`：

- Drone 私有文件只放 `~/.pi/agent/drone/`；`settings.json` 不写 Drone 私有键；共享文件只经 Pi 的 manager 写，写前重读。
- 同名包以随 App 的锁定版为准，只跳过用户层同名副本；第三方包、`extensions/*.ts` 照常加载。
- 「你运行在 Drone」这类提示和事件只写在宿主内联扩展 `drone-host`，共享包里不写。
- 宿主 `uiContext` 遇到终端专属方法降级为 no-op，不抛错。
- 会话侧车文件不放进共享的 `sessions/`。

**新能力默认先写成 Pi 扩展。** 扩展和宿主只走四条原生通道：工具结果 `details`、`pi.appendEntry` 条目、`ctx.ui` 对话框和状态、`pi.events` 版本化请求。宿主里不新增 customTools、闭包注入或 inline 扩展；确实做不到的，在 PR 里写明理由和属于上面六项中的哪一项。

完整能力地图和规则见 [Pi 注入约定](docs/PI-INJECTION.md)。

## 仓库定位

原生桌面前端 UI 已迁移至独立仓库 [Gyoungwe/drone-nsh](https://github.com/Gyoungwe/drone-nsh)。本仓聚焦 **NSH 宿主后端、科研 Harness、共享契约与扩展锁表**：`packages/backend`（含 `src/nsh-host`）提供宿主服务（凭据应答、宿主事件、任务授权、计算工具、存储登记、bot 子会话、HTTP/SSE 网关），`packages/harness`（`@gyoungwe/drone-harness`）负责能力路由和资源简介，`packages/contracts` 与 `packages/shared` 提供公共契约与共享领域类型，`extension-packages/` 锁定随 App 打包的纯 Pi 扩展。领域能力是纯 Pi extension（扩展），由 [drone-pi-extensions](https://github.com/Gyoungwe/drone-pi-extensions)（本机目录 `../drone-pi-extensions`）发布，装进普通 Pi 就能用、不依赖 Drone；本仓把它们随 App 内置、同进程运行，第三方扩展像原生 Pi 一样运行。用词统一为 extension（扩展），扩展不带界面。接法见[纯 Pi extension 约定](https://github.com/Gyoungwe/drone-pi-extensions/blob/main/docs/PI-EXTENSION-CONVENTIONS.md)。`plugin-api` 不再发版：Node 工具代码挪进扩展仓后停止维护。下文及 skill 中“插件”、托管运行时、P5 等描述属于正在退役的托管模式。

改代码前读 [项目索引](docs/INDEX.md)。双仓改动用 [drone-maintenance](.agents/skills/drone-maintenance/SKILL.md)，删旧轨/合包/拆大文件用 [drone-slimming](.agents/skills/drone-slimming/SKILL.md)。详细约束见 [维护红线](.agents/skills/drone-maintenance/references/red-lines.md)。

## 沟通要求

1.直接用中文和我沟通

2.我在这个worktree工作时，设计完直接重启让我看

## 前端视觉与移动 Web 网关设计规范

- **唯一设计规范事实源**：原生桌面前端 UI 已整体迁至 `Gyoungwe/drone-nsh`（本仓不再包含旧 Electron `packages/desktop` 渲染器代码）。全套科研工作台视觉与交互规范以 `../drone-nsh/DESIGN.md` 为唯一事实源，跨工具执行指引见 [drone-ui-design](.agents/skills/drone-ui-design/SKILL.md)（历史参考见 [visual-language.md](docs/design/visual-language.md) 与 [splash.md](docs/design/splash.md)）；严禁在本仓复制整份 Token 表造成双轨漂移，桌面端界面改动请在 `Gyoungwe/drone-nsh` 中执行并验收。
- **移动 Web 网关强制约束**：修改 `packages/backend/src/nsh-host/mobile-gateway/mobile-web-styles*.ts` 及本仓任何移动 Web / WebView 视图时，必须满足以下三项：
  1. **同源 Token 与断点对齐**：色彩（Warm Alabaster 精确色值，零冷蓝）、圆角（`RADIUS` 8 级）、4px 间距与 M3 5 档断点（`@media (min-width: 600px / 840px)`）严格与 `../drone-nsh/DESIGN.md` 同源对齐。
  2. **正交 Web 校验**：结合 `modern-web-guidance` 校验浏览器现代 CSS/HTML 最佳实践（仅作用于 Web 视图，与 `drone-nsh` 原生 TSX 正交）。
  3. **实机双端对比验收**：验收必须交付手机（`390×844`）与平板（`768×1024`）2× Retina Before/After 对比图。

## 反膨胀红线（必须遵守）

1. **唯一契约所有者。** 领域 schema、验证和状态归对应扩展或共享契约。`plugin-api` / `shared` 不新增业务镜像；宿主保留通用传输和必要的宿主机制。已公开旧导出按迁移计划兼容到下一破坏性版本。
2. **切流即退役。** 先验证替代入口、权限和回读；切流 PR 同步移除被替代的实现、路由或导出，不留未批准的 fallback。纯瘦身、迁出与重构用 `node scripts/check-bloat.mjs --require-net-decrease` 验证业务净行数小于零，测试、文档和生成物不计入。
3. **体积预算。** 新业务文件 ≤350 行。保留 400 行结构棘轮；超过 500 行或列入防膨胀名单的文件只减不增。旧领域包冻结，不新增文件；源码 `src/` 不新增 `.mjs` 或手写 `.d.mts`。不新建不足千行业务代码的微包，先看现有 owner 能否承接。
4. **不堆过程物。** 新 `docs/` 文件 ≤12 KiB；盘点、截图和门禁日志留在 PR，不新增过程记录。正式发版归档需明确授权。不要新增 Git 追踪的构建产物，也不跨仓复制 `SKILL.md`；已有交付产物按棘轮和独立提交规则处理，切流前不直接移除。
5. **研究路径控制 token。** 常驻 `SKILL.md` 新增索引 ≤3 KiB，旧长文只减不增；细节按需读。只读局部查询走快路径，深研必须设预算及明确停止条件；省 token 不得跳过审批、证据核对或写后回读。
6. **不留半迁移胶水。** 按[胶水退役计划](docs/glue-retirement-plan.md)推进。新共享领域模块放在 `packages/shared/src/` 或 `packages/contracts/src/`，旧 `shared/src/ipc.ts` 保持退役。`shared/src` 不新增指向其他包的 `export *` 重导出或遮蔽层，也不新增 `legacy-*` 文件；已有遮蔽（#429/#430）兼容到下一破坏性版本。`p5-*` 是进行中的 P5 模块，不算胶水。只有一个实现且不跨插件边界的 Port/Adapter/Facade 不新建，改为直接调用。冻结包（research/discovery/inquiry/extensions）先切流，包外引用清零后才整块退役。Knip 等扫描结果只作线索，动态入口须先核对消费者。删除 `plugin-api` 公开导出须纳入破坏性版本。

## 架构与安全

- **R1–R2：** Pi SDK 运行时值限 backend `session-engine/**` 及登记迁移白名单；其他地方仅用类型。领域包不依赖 Electron/Pi SDK/backend。当前 Pi SDK 基线 `1.10.0`。
- **R4–R7：** 不新增 `Symbol.for("drone.*")` 或跨包相对路径读取 `.pi/`；tasks → knowledge、research → knowledge 单向；`@drone/compute` 仅依赖 `@drone/shared` 和 Node，IO 由组合根注入。
- NSH 宿主路由与事件契约同步 `packages/shared` / `packages/contracts` / `packages/backend`；同步校验跨仓 `drone-nsh` 协议兼容性。
- 授权、Vault/工作区路径隔离、写后回读、JsonStore 原子持久化与损坏处理不可省。不提交凭据、Vault 正文、会话正文、`results/` 或本地私有状态。不碰 B8 等暂缓项，不发布 npm、不打 tag。

## 实施与验收

- 先复用已有实现并写能失败的行为测试，再小步改动。依赖公开接口，按单一职责分层，纯逻辑不读全局；用组合而非继承。只在信任边界校验，错误默认上抛，不加空 `catch`、猜测性回退、无需求开关或重试。
- 不新增模块级 `let`、自写继承、`any`、双重断言、非空断言、跳过或拉长测试；函数 ≤60 行。结构与行为改动分开，非平凡 diff 提交前用 code-simplifier 复核。生成物不与源码混提。
- **代码分析工具（根 devDependencies，`npm ci` 后可直接调用，不另装、不升级）：** 删代码、改引用或收口契约前，按需自行调用并在回执写出命令与命中数。`npm run knip -- --workspace <包路径>` 找未用文件/导出/依赖，配置在 `knip.ts`；`npx ast-grep run -l ts -p '<模式>' <路径>` 做结构化查找，确认命中后才加 `-r` 改写；ts-morph 用于按类型符号追溯声明、改写 import，一次性脚本放 `.local/codemods/*.mjs`（已忽略、能解析依赖）用 `node` 运行，不入库。三者结果只是线索：动态入口、清理禁区和公开合同须人工核对；ts-morph 的 `getImplementations()` 不计对象字面量实现，须配合 `findReferences()`。
- **瘦身/退役**先跑 `npm run knip` 拿候选（配置 `knip.ts`，scripts 全部当入口）；结果有误报，删前逐个 grep 确认。
- **界面与打包验收**用 `playwright-cli` 挂调试端口看页面结构，在 `.local/<单号>/` 下运行；并行时各用各的会话名与端口。
- **找代码**先用 LSP 符号大纲定位再 Read 读那一段；`findReferences` 不完整，改 `plugin-api`/`shared` 契约须 grep 确认引用面。
- **等待**不写 `sleep` 循环：后台运行加完成通知；CI 用 `gh run watch <id> --exit-status` 或 `gh pr checks <n> --watch`。
- 完整 PR：`npm run lint && npm run typecheck && npm test && npm run build && npm run check:arch`。已有棘轮基线只降不升；仅原样搬动才经解释使用 `--allow-moves`。更新索引和必要的 `PITFALLS.md` 条目。
- 只有真实会话或实际安装包运行证据能标 PASS。涉及升级加 `npm run test:upgrade`；真实 SDK 冒烟遵守凭证隔离。执行日志超过 30 行时归档旧记录并保留链接。
