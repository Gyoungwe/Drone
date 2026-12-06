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

本仓发布 Drone 界面和科研 harness：`packages/harness`（`@gyoungwe/drone-harness`，随 App 内置）负责能力路由和资源简介，宿主只保留凭据应答、宿主事件、任务授权、计算工具、存储登记、bot 子会话等。领域能力是纯 Pi extension（扩展），由 [drone-pi-extensions](https://github.com/Gyoungwe/drone-pi-extensions)（本机目录 `../drone-pi-extensions`）发布，装进普通 Pi 就能用、不依赖 Drone；本仓把它们随 App 内置、同进程运行，第三方扩展像原生 Pi 一样运行。用词统一为 extension（扩展），扩展不带界面，界面由本仓自带。接法见[纯 Pi extension 约定](https://github.com/Gyoungwe/drone-pi-extensions/blob/main/docs/PI-EXTENSION-CONVENTIONS.md)。`plugin-api` 不再发版：Node 工具代码挪进扩展仓后停止维护。下文及 skill 中“插件”、托管运行时、P5 等描述属于正在退役的托管模式。

改代码前读 [项目索引](docs/INDEX.md)。插件改动用 [drone-plugin-dev](.agents/skills/drone-plugin-dev/SKILL.md)，双仓用 [drone-maintenance](.agents/skills/drone-maintenance/SKILL.md)，删旧轨/合包/拆大文件用 [drone-slimming](.agents/skills/drone-slimming/SKILL.md)。详细约束见 [维护红线](.agents/skills/drone-maintenance/references/red-lines.md)。

## 沟通要求

1.直接用中文和我沟通

2.我在这个worktree工作时，设计完直接重启让我看

## 设计要求

做完一组ui，就需要在结果汇报文档里预留组接口说明；并且相同的ui优先使用同一模版接口

- **视觉规范**：[visual-language.md](docs/design/visual-language.md)（Quiet Monochrome Research Workbench v2：去框化细线、植物线描、克制流光、昆虫编队、出版物级字标）。重写任何界面前先过其中的「防走偏自检清单」；启动动画定稿见 [splash.md](docs/design/splash.md)。
- **接口说明与共用模板**登记在 [`v2/INTERFACES.md`](packages/desktop/src/renderer/src/v2/INTERFACES.md)：做完一组界面补一节（积木、props / store / 动作函数、用了哪些模板）；同类界面先复用其中模板（菜单、输入弹窗、确认弹窗、提示条、弹层正文、品牌锁字）。
- **扩展 Token** 放 `styles/drone-tokens.css`（`globals.css` 体积冻结）；颜色一律走语义 Token，不写死明暗色值。
- **现代 Web 平台优先（[`GoogleChrome/modern-web-guidance`](https://github.com/GoogleChrome/modern-web-guidance) 强制流程）**：
  1. **改前先查**：修改任何前端 UI 文件（`packages/desktop/src/renderer/**/*.{tsx,jsx,css,html}`，不含单测与 `i18n/`）前，**必须先**执行 `DISABLE_TELEMETRY=1 modern-web-guidance search "<2-5 word English query>"` 并 `retrieve "<guide-id>"` 读取标准方案（仓库根 [`.mwgrc`](.mwgrc) 已锁定 `baseline: "limited"` + `allowVolatileFeatures: true` 适配 **Electron 43.3 / Chromium 150**，优先采用原生 `<dialog closedby>`、`Popover`、`Top Layer`、CSS Anchor Positioning、`@container`、`CSS.highlights`、`field-sizing: content`、`content-visibility: auto` 等能力，**不写旧版浏览器兼容兜底或重型第三方 UI 库**）。
  2. **双引擎 Hook 强制守卫**：[`.agents/hooks.json`](.agents/hooks.json)（Antigravity）与 [`.claude/settings.json`](.claude/settings.json)（Claude Code）均已挂载 [`.claude/hooks/modern-web-guidance-hook.mjs`](.claude/hooks/modern-web-guidance-hook.mjs)——`SessionStart` 每 12 小时自动检查并静默升级本机 `modern-web-guidance` CLI 与全局 Skill；`PreToolUse` / `PostToolUse` / `Stop` 自动核验改 UI 前是否已完成指南检索（纯文案/重命名可执行 `node .claude/hooks/modern-web-guidance-hook.mjs --ack-trivial "<原因>"` 显式登记），并在收尾时强制跑 Biome、结构棘轮与 `@drone/desktop` 类型校验。
  3. **改完验证与前后对比铁律**：实现后须逐条核对所检索的 `modern-web-guidance` 指南，通过静态/单测/构建检查，并启动真实开发版采集**改前 vs 改后两个版本的实机对比截图**（截完图立即干净退出开发版 Electron/Vite 进程），经负责人点头确认后再合入。

### V2 共享原语与统一几何文法（强约束，后续所有 worker 必须遵守）

- **12 个共享原语统一入口（`packages/desktop/src/renderer/src/v2/primitives/index.ts`）**：严禁在页面中另造局部按钮、标签、胶囊、开关、折叠或浮层样式，必须从 `v2/primitives` 导入复用：`EditorialModal` / `EditorialSheet`、`V2Button`、`Segmented`、`UnderlineTabs`、`Switch`、`Select`、`StatusChip`、`FilterPillGroup`、`ActionChip`、`MetaTag` / `CountBadge`、`PopoverCard` / `ContextMenu`、`Fold` / `InlineBanner`。
- **8 级圆角与形态分工（禁止混搭）**：
  - 居中弹窗 / 大浮层：`var(--radius-dialog)` (18px) → `EditorialModal` / `EditorialSheet`；
  - 主工作区与右栏：`var(--radius-xl)` (14px) + 1px 细线 → `WorkbenchShell` / `ResizableRail`；
  - 浮层菜单 / 气泡 / 提示条 / 横幅：`var(--radius-lg)` (10px) → `ContextMenu` / `PopoverCard` / `ToastStack` / `InlineBanner`；
  - **动作按钮与表单控件**：**一律 `V2Button` + `var(--radius-md)` (8px)，严禁给普通动作按钮加 `999px` / `.is-round` 全圆角**；移动端触控按钮统一使用 `<V2Button size="touch">`（`min-block-size: 44px`，8px 圆角）；
  - **胶囊专享（`999px`）**：严格保留给 `Switch`、`Segmented`、`FilterPillGroup`、`ActionChip`、`CountBadge`；
  - **只读元标签 / 双链芯片**：`var(--radius-sm)` (6px) + 等宽字 → `MetaTag`；
  - **实时状态指标**：**无框 Zero-Box**（6px 语义圆点 + 11px 字）→ `StatusChip`，严禁套实心底色或外框；
  - **页面级子视图导航**：**1px 底线** → `UnderlineTabs`，严禁与局部黑胶囊 `Segmented` 叠放。
- **弹窗单一 Top Layer 规则**：严禁裸写 `<dialog>` 或手写 `div` 遮罩，所有弹窗与大浮层一律经 `EditorialModal` / `EditorialSheet`（原生 `<dialog closedby>` + `showModal()` + 显式 `margin: auto`）进入浏览器 Top Layer，确保设置大层内再弹二级弹窗零压盖。
- **双端 4 态实机验收矩阵**：任何涉及布局、导航或弹层的改动，实机验证必须覆盖「全屏（`1440×900`）+ 非全屏（`960×640`）× 左/右边栏展开与收缩」共 4 态布局，以及移动端 `390×844` 零破版、零横向裁切、核心触控热区 `>=44px`；截完图立即干净退出全部 Electron/Vite 进程并 `ps` 确认 0 残留。

## 反膨胀红线（必须遵守）

1. **唯一契约所有者。** 领域 schema、验证和 UI 状态归对应插件。`plugin-api` / `shared` 不新增业务镜像；宿主保留通用传输和必要的宿主机制。renderer 只依赖 `@drone/shared`，不直接导入领域插件；已公开旧导出按迁移计划兼容到下一破坏性版本。
2. **切流即退役。** 先验证替代入口、权限和回读；切流 PR 同步移除被替代的实现、IPC、store 或导出，不留未批准的 fallback。纯瘦身、迁出与重构用 `node scripts/check-bloat.mjs --require-net-decrease` 验证业务净行数小于零，测试、文档和生成物不计入。
3. **体积预算。** 新业务文件 ≤350 行。保留 400 行结构棘轮；超过 500 行或列入防膨胀名单的文件只减不增。旧领域包冻结，不新增文件；源码 `src/` 不新增 `.mjs` 或手写 `.d.mts`。不新建不足千行业务代码的微包，先看现有 owner 能否承接。
4. **不堆过程物。** 新 `docs/` 文件 ≤12 KiB；盘点、截图和门禁日志留在 PR，不新增过程记录。正式发版归档需明确授权。不要新增 Git 追踪的构建产物，也不跨仓复制 `SKILL.md`；已有交付产物按棘轮和独立提交规则处理，切流前不直接移除。
5. **研究路径控制 token。** 常驻 `SKILL.md` 新增索引 ≤3 KiB，旧长文只减不增；细节按需读。只读局部查询走快路径，深研必须设预算及明确停止条件；省 token 不得跳过审批、证据核对或写后回读。
6. **不留半迁移胶水。** 按[胶水退役计划](docs/glue-retirement-plan.md)推进。新接口只进 `shared/src/host-api/<domain>.ts`，旧 `shared/src/ipc.ts` 只删不增。`shared/src` 不新增指向其他包的 `export *` 重导出或遮蔽层，也不新增 `legacy-*` 文件；已有遮蔽（#429/#430）兼容到下一破坏性版本。`p5-*` 是进行中的 P5 模块，不算胶水。只有一个实现且不跨插件边界的 Port/Adapter/Facade 不新建，改为直接调用。冻结包（research/discovery/inquiry/extensions）先切流，包外引用清零后才整块退役。Knip 等扫描结果只作线索，动态入口须先核对消费者。删除 `plugin-api` 公开导出须纳入破坏性版本。

## 架构与安全

- **R1–R3：** Pi SDK 运行时值限 backend `session-engine/**` 及登记迁移白名单；其他地方仅用类型。领域包不依赖 Electron/Pi SDK/backend/desktop；renderer 经 CJS preload 的 `window.pi` 通信。当前 Pi SDK 基线 `1.8.0`。
- **R4–R7：** 不新增 `Symbol.for("drone.*")` 或跨包相对路径读取 `.pi/`；tasks → knowledge、research → knowledge 单向；`@drone/compute` 仅依赖 `@drone/shared` 和 Node，IO 由组合根注入。
- IPC 同步 shared、preload、main、backend 和事件转发；中英文案同时改；Zustand selector 返回稳定引用；插件 renderer API 同步类型、shim 和资源声明。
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
