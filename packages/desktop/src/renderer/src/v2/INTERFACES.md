# V2 界面接口说明

每做完一组界面在这里补一节：这组由哪些积木组成、对外接口（props / store / 动作函数）、用了哪些共用模板。
同类界面优先复用下面「共用模板」，不再各写一套。视觉规范见 `docs/design/visual-language.md`（重写前先过其中的自检清单）。

## 共用模板

| 模板 | 接口 | 用在哪里 |
| --- | --- | --- |
| 弹窗卡片 / 大浮层 | `<EditorialModal open title onClose? subtitle? tone? showTopAccentBar? badgeText? leadingMark? size? footerHint? actions? footer? role? blockEnter? onSubmit? testId?>`（`components/ui/EditorialModal.tsx`，底层原生 `<dialog closedby="any"\|"closerequest"\|"none">` + `showModal()` + Top Layer + `margin: auto`）与 `<EditorialSheet open onClose? ariaLabel? ariaLabelledBy? closeOnBackdropClick? className? testId?>`（`components/ui/EditorialSheet.tsx`，全屏大浮层/移动端全宽与左抽屉变体） | 全部居中弹窗（含 `VaultDeepContentTidyModal`、`MemoryConsolidateModal`、`ScheduleCreateModal`、`OnboardingModal`、`AskDialog`）与大浮层/抽屉（`SettingsSheet`、`ImagePreviewOverlay`、`MobileSidebarDrawer`）；旧 `ActionSurface` 已退役 |
| 12 共享原语桶（`v2/primitives/`） | 统一入口 `v2/primitives/index.ts`（`primitives.css` + `primitives-nav.css`），锁定 8 级几何文法：动作按钮 `V2Button`（`variant: primary\|secondary\|ghost\|destructive\|link`，`size: xs\|sm\|md\|touch`，统一 `var(--radius-md)` 8px 严禁 999px）；页签 `UnderlineTabs`（1px 底线 + 方向键）；筛选胶囊 `FilterPillGroup`（`single\|multi`，999px 专享）；工具芯片 `ActionChip`（26px 999px）；元标签 `MetaTag`（6px 等宽）与 `CountBadge`（999px `tabular-nums`）；原生浮层 `PopoverCard`（`popover="auto"\|"manual"` + `position-anchor` + `position-try-fallbacks`）；原生折叠 `Fold`（`<details>`/`<summary>`）；页内横幅 `InlineBanner`（`<aside role="status\|alert">`，10px）；重导出并增强 `Segmented`（`count`/`size`/`fullWidth`）、`Select`（`size`/`placeholder`/`className`）、`Switch`、`StatusChip`、`EditorialModal`、`EditorialSheet`、`ContextMenu` | 全部 V2 桌面与移动端页面（W2/W3/W4 严禁再造局部按钮/标签/胶囊/弹层类） |
| 菜单（右键 / 下拉 / 账户） | `useContextMenuStore.getState().open(x, y, groups)`；`groups: ContextMenuItem[][]`，项 `{ id, label, hint?, onSelect, danger?, disabled?, checked? }`（`hint` = 第二行说明） | 会话、项目右键；排列方式；「移动到」二级菜单（在原坐标再 `open` 一次）；输入框的项目 / 权限芯片 |
| 输入框 | `useComposerController()`（`components/composer/use-composer-controller.ts`：草稿、发送 / 停止 / 排队、/ 命令、@ 引用与子智能体、图片、拖入与回形针文件 `files.attachPath`、键盘）+ 部件 `ComposerNotices / ComposerMenus / ComposerQuotes / ComposerInputBody`（`ComposerParts.tsx`）；外壳只写外框与底栏 | 旧 `Composer` 与 V2 `ResearchComposer` 同一套逻辑与部件；之后的会话页输入框直接复用 |
| 输入弹窗 | `useContextMenuStore.getState().askText({ title, initial, confirmLabel, onSubmit })`，由 `blocks/DialogLayer` 渲染 | 会话重命名、项目重命名 |
| 确认弹窗 | `askConfirm({ title, body?, confirmLabel, danger? }): Promise<boolean>`（`confirm-store.ts`），渲染为弹窗卡片模板（danger → 红字按钮 + 「不可逆」），不用系统 `window.confirm` | 删除会话、删除项目；固定文案的两处封装在 `product-confirms.ts`：`askRestartConfirm(running)`（有回合在跑时安装更新 / 启用研究技能）、`askTrashConfirm(name)`（文件右键「删除」，经 `ResourceSidebar confirmTrash` 传入） |
| 提示条 | `pushToast(severity, titleKey, detail?)`，由 `blocks/ToastStack` 渲染，detail 支持轻量 Markdown；停留 `toastDurationMs(detail)`（4.5–12s，按字数）。普通 Toast `detail` 经 `localizeRuntimeMessage(raw, language)`（`i18n/localize-runtime-message.ts`）双向中英本地化；扩展通知（`toast.extensionNotification`）经 `formatExtensionNotice(message, language) → { titleKey, hintKey?, source?, sourcePath?, body }`（`extension-notice.ts`）整理为双语「来自 文件名 · 要点 · 明细列表」 | 会话已移动、操作失败、插件通知 |
| 宿主授权窗（主进程） | `showHostPromptSheet(window, { kind, title, detail, approve, deny, hint }, signal?) → Promise<boolean>`（`main/ui-plugins/window-sheets.ts`；页面 `host-prompt-page.ts`、窗口 `host-prompt-window.ts`）：无 preload、关 JS、沙箱的独立小窗，EditorialModal 外观；决定只来自一次性 nonce 链接，关闭 / Esc / 取消 = 拒绝；与同窗口其它宿主对话框排队。正文写法：空行分段、「标签：」加粗、「- / •」成列表 | 插件任务授权、插件策略授权、远程计算确认（安全边界上的决定不放进页面） |
| 弹层正文 | `<PopupText text />`（`popup-text.ts`：段落 / 加粗 / 行内代码 / 列表 / 代码块；不渲染链接与 HTML） | 确认弹窗正文、提示条说明、权限卡说明 |
| 外观 | `popups.css`（范围 `:root[data-ui="v2"]`，系统无衬线字体，等宽只给命令与路径） | 提示条、权限卡、右键菜单（居中弹窗与大浮层样式在 `components/ui/editorial-modal.css` 与 `editorial-sheet.css`） |
| 品牌锁字 | `<WordmarkLockup size? eyebrow? title? subtitle? status? />`（`components/ui/WordmarkLockup.tsx`；`size: "hero" \| "compact"`，`status: "loading" \| "done" \| "idle"` 决定状态点颜色） | 启动动画（hero）；关于页等用 compact（新任务首页按负责人定沿用原时钟问候，不用锁字） |
| 静止草坪 | `<MeadowLine className? />`（`components/ui/MeadowLine.tsx`；画布复用启动动画的 `attachCanvas` 与 `renderMeadowStill(frame)`：同一条地平线、128 株草叶与 10 处剪影，定格在播完的样子，取语义 Token 随主题重画；高 88px，透明度由调用方控制） | 新任务首页输入框下方；后续空状态 / 收尾处 |
| 资源简介薄层 | 宿主 `getResourceBriefs(items) / generateResourceBriefs(items ≤6) / setResourceBrief(key, zh)`（`shared/host-api/resource-briefs.ts`，键 `${kind}:${id}` = 行 id，kind ∈ skill / repo / mcp / plugin / tool）；渲染端 `useResourceBriefs(items, ready)` 合上未过期简介（行模型带 `briefInput` 与 `brief?`）、`useBriefStore`（`progress` 供 `StreamBar` + 「正在生成中文简介 n/N」、`enqueue` 供安装流程）、抽屉部件 `<BriefEditor input original />`；输入构造统一用 `skills/brief-inputs.ts` | 技能与连接页的行说明与管理抽屉；之后 Bot 页能力清单直接复用 |
| 统一主页面外壳 | `<WorkbenchShell header? side? sideHeader? sideLabel? sideOpen? onSideOpenChange? defaultSideOpen? compactBreakpoint? testId? className?>`（`v2/shell/WorkbenchShell.tsx` + `workbench-shell.css`）：中间主框与右侧栏均为 `14px` 圆角细边框卡片（`4px 10px 10px` 呼吸边、`8px` 间距）；桌面端（`>767px`）恒为同图层 `data-mode="embedded"` 静态 flex 挤压（默认 `340px`，拖拽上限随视口钳制；仅 `<=767px` / `.v2-canvas.is-mobile` 移动端退化为全宽覆盖抽屉）；顶栏内置纯图标三点三线开关 `<SideToggleButton />` | 全部 V2 主页面：首页、会话、项目空间、Bot、主机、技能、知识与记忆、日程（设置页 `SettingsSheet` 同步 `14px` 圆角无暗色蒙层） |

### V2 统一几何文法总表（8 级圆角与形态强约束）

| 形态级别 | 圆角 / 外观 | 唯一对应原语 | 严禁越界规则 |
| --- | --- | --- | --- |
| 居中弹窗 / 大浮层 | `var(--radius-dialog)` (18px) + 原生 `<dialog closedby>` Top Layer | `EditorialModal` / `EditorialSheet` | 禁裸 `<dialog>`、禁 div 遮罩、禁第二套页头/底栏/关闭钮 |
| 主工作区与右栏 | `var(--radius-xl)` (14px) + 1px 细线 | `WorkbenchShell` / `ResizableRail` | 保持统一壳层，不另写双栏容器 |
| 浮层菜单 / 气泡 / 横幅 | `var(--radius-lg)` (10px) | `ContextMenu` / `PopoverCard` / `ToastStack` / `InlineBanner` | 禁手写绝对定位菜单/警示框 |
| 动作按钮与表单控件 | `var(--radius-md)` (8px) | `V2Button` / `Select` / 文本输入框 | 严禁给普通动作按钮加 `999px`；移动端用 `V2Button size="touch"` (≥44px) |
| 态与选（胶囊专享） | `999px` 全圆角 | `Switch` / `Segmented` / `FilterPillGroup` / `ActionChip` / `CountBadge` | 全圆角严格保留给开关、分段、筛选、工具芯片与计数角标 |
| 只读元标签 / 双链芯片 | `var(--radius-sm)` (6px) + 等宽字 | `MetaTag` | 收编来源/分类/双链/调度器/端点小标签 |
| 实时状态指标 | 无框 Zero-Box（6px 语义圆点 + 11px 字） | `StatusChip` | 严禁套实心底色或外框胶囊 |
| 页面级子视图导航 | 1px 底线 | `UnderlineTabs` | 页面顶层切换用下划线页签，不与 `Segmented` 叠放 |

### 12 共享原语 Props 契约总表（`v2/primitives/index.ts`）

| # | 原语 | 核心 Props |
| --- | --- | --- |
| 1 | `EditorialModal` / `EditorialSheet` | `open`, `title`, `onClose?`, `subtitle?`, `tone?`, `size?`, `actions?`, `footer?`, `closeOnBackdropClick?`, `testId?` |
| 2 | `V2Button` | `variant?: "primary"\|"secondary"\|"ghost"\|"destructive"\|"link"`, `size?: "xs"\|"sm"\|"md"\|"touch"`, `iconOnly?: boolean`（+ `ButtonHTMLAttributes`） |
| 3 | `Segmented` | `value`, `options: { value, label, count?: number }[]`, `onChange`, `label`, `size?: "sm"\|"md"`, `fullWidth?: boolean` |
| 4 | `UnderlineTabs` | `tabs: { id, label, count?: number, disabled?: boolean }[]`, `value`, `onChange`, `ariaLabel`, `className?`, `testId?` |
| 5 | `Switch` | `checked`, `onCheckedChange`, `indeterminate?`, `disabled?`（+ `ComponentProps<"button">`） |
| 6 | `Select` | `value`, `options: { value, label }[]`, `onChange`, `label`, `disabled?`, `size?: "sm"\|"md"`, `placeholder?`, `className?` |
| 7 | `StatusChip` | `tone: "ok"\|"idle"\|"err"\|"working"\|"warn"`, `children` |
| 8 | `FilterPillGroup` | `mode?: "single"\|"multi"`, `items: { id, label, count?, suffix?, active, disabled?, title? }[]`, `onToggle`, `ariaLabel`, `className?`, `testId?` |
| 9 | `ActionChip` | `icon?`, `label`, `trailing?`, `caret?: boolean`, `active?: boolean`（+ `ButtonHTMLAttributes`） |
| 10 | `MetaTag` / `CountBadge` | `MetaTag`: `tone?: "default"\|"accent"\|"warn"`, `href?`, `onClick?`, `title?`, `className?`, `testId?`, `children`; `CountBadge`: `count`, `tone?: "default"\|"warn"`, `ariaLabel?`, `className?`, `testId?` |
| 11 | `PopoverCard` / `ContextMenu` | `PopoverCard`: `id?`, `open?`, `onOpenChange?`, `mode?: "auto"\|"manual"`, `anchorName?`, `placement?`, `ariaLabel?`, `className?`, `testId?`, `children`; `ContextMenu`: `useContextMenuStore().open(x, y, groups)` |
| 12 | `Fold` / `InlineBanner` | `Fold`: `summary`, `trailing?`, `name?`, `defaultOpen?`, `open?`, `onToggle?`, `className?`, `testId?`, `children`; `InlineBanner`: `tone?: "info"\|"warn"\|"err"\|"ok"`, `title?`, `actions?`, `className?`, `testId?`, `children?` |

## 首页（`blocks/HomeBlock`）

- 结构：`HomeGreeting now`（`chat/EmptyState` 导出：衬线时钟 `tabular-nums` + 日期 + 问候 + 介绍）
  → `ResearchComposer` → `MeadowLine`（静止草坪，透明度 0.55）。
- 负责人定：沿用之前的字标 / 时间 / 文本方案，不加 `WordmarkLockup`；不要每日发现、主页卡片、插件主页区。
- 首页聚焦态保持轻薄，不做额外图标底框。
- 主区路由 `v2-route.ts`：`resolveV2Route(view, showEmpty, knowledgeLayer?)` → 对应积木；`projects` → 项目空间；没有落脚处的旧视图值（`plugin:*`）按聊天处理。

## 确认层（`blocks/ConfirmLayer`）

- `useConfirmRequests(sessionId)`（共享 hook）：问询、信任请求的订阅与应答。
- 权限卡 `blocks/PermissionCard`：状态与应答链 `useApprovalDock(sessionId)`；
  展示结构 `toPermissionView(request)` → `{ action, heading?, agent?, risk, subject, rule?, notes }`。
  按钮档位（K4）：普通请求「拒绝 / 本项目总是 / 本会话 / 只这一次」；`sessionOnly`（不可逆命令等）去掉「本项目总是」；
  `explicit`（候选采纳、扩展 `ctx.ui.confirm`）与 bot 首派只给「拒绝 / 允许」，S / A 快捷键不生效。

## 侧栏 · 项目（`blocks/SidebarProjects`）

- 挂载：`<WorkbenchNav sessions={<SidebarProjects />} account={<SettingsButton />} />`（两个插槽都必传；不显示任何数字，没有插件入口与「全部项目」入口）。
- 数据：`useSidebarSessionsData()`（`workbench/SidebarSessions.tsx`）→ `arrangeProjectGroups(groups, prefs, locale)`（日常置顶 / 移除过滤 / 显示名 / 排序）。
- 偏好：`useSidebarPrefs`（`sidebar-prefs.ts`，localStorage `drone.v2.sidebar`，逐字段校验）
  `{ sort: "recent" | "name" | "count", aliases, hidden }`；动作 `setSort / setAlias / hide`。
- 动作（`project-actions.ts`）：`moveSessionTo(session, { cwd, label })`、`startTaskIn(cwd)`、`openProjectSpace(cwd)`（菜单「打开项目空间」：先 `select(cwd)` 再切 `projects`）、`openProjectMenu(x, y, group, t)`（先只读查信任）、`buildProjectMenu(group, t, trust?)`、`buildSortMenu(sort, t)`、`buildMoveMenu(session, groups)`；
  会话菜单 `buildSidebarSessionMenu(session, t, onMove?)`（`session-menu.ts`）。
- 拖动：会话行 `dataTransfer` 类型 `SESSION_DRAG_TYPE`（值为 sessionId），项目行接收并调用 `moveSessionTo`。
- 后端：`pi.moveSessionToProject(sessionId, sessionFile, targetCwd) → { sessionFile }`（SDK 分叉到目标目录 → 回读 → 删除原会话；失败撤掉副本）。

## 项目信任补救（T728，散在原来发问的地方，不做管理页）

- 状态：`useProjectTrustStore`（`stores/project-trust.ts`）`{ states[cwd], refresh(cwd), review(cwd) }`；
  `refresh` = 只读 `pi.getProjectTrust(cwd) → ProjectTrustState { trusted, decision, protectedResources }`，不弹窗；
  `review` = `pi.reviewProjectTrust(cwd)`，宿主重新弹 `TrustDialog`（确认层模板），只按用户作答改信任。渲染端没有直接设值的接口。
- 发送前引导：`confirmTrustBeforeSend(cwd)`（`useComposerSend.handleSend` 调用）：已信任直接发；未信任先弹信任窗，拒绝则不发、草稿留着、提示条说明原因。
- 入口：`WithheldNote`（交付核验拦下 + 项目未信任时）「信任这个项目」；项目右键「信任这个项目… / 取消信任…」；
  权限芯片菜单「本项目已总是允许 N 项」→ `buildAllowedMenu(patterns, onRevoke, t)` 逐条撤销（`pi.listProjectAllowed / revokeProjectAllowed`）。
- 模板：菜单模板（`ContextMenu`）、确认弹窗（`TrustDialog`）、提示条（`pushToast`）、`v2-link-btn is-strong`。

## 侧栏 · 账户

- 负责人定：V2 不要头像 / 称呼 / 版本，底部只留设置入口：`<WorkbenchNav account={<SettingsButton />} />`
  （`blocks/SettingsButton`：与导航项同一样式，展开时图标 + 「设置」、收起时只剩图标，点击 `openWith("appearance")` 打开系统设置大页面；也可 ⌘,）。仅当 `useUpdateStore((s) => s.state?.phase === "downloaded")` 为真时，右上角叠加极克制的 `6px` `var(--color-ok)` 语义绿点并补充 `aria-label` / `title`，供忙碌用户感知新核心已就绪。
  更新在设置 › 关于（`updateAction`）；`stores/update.ts` 首次收到 `phase === "downloaded" && kind === "core"` 时按版本号去重推送一条非阻塞 `info` Toast（`toast.coreUpdateReady`）。

## 启动动画（`components/shell/SplashHost`）

- 挂载：`main.tsx` 在外壳旁渲染 `<SplashHost version={import.meta.env.DRONE_VERSION} />`；规范见 `docs/design/splash.md`。
- 策略（`splash.ts`）：`shouldPlaySplash()`（设置开关 + 本次运行只播一次）、`splashMode(version) → "full" | "fast"`
  （版本未完整播过 → full）、`markSplashPlayed(version)`；设置页仍用 `isSplashEnabled / setSplashEnabled`。
- 画面：`<DroneSplashOverlay copy fast? durationMs? externalProgress? holdAfterCompleteMs? insetTopPx? skip? onComplete? visible? className? />`；
  `copy: { ariaLabel, eyebrow, title, subtitle, milestones: { pending, done }[4] }`（文案在 `home.splash`）。
- 时间轴（`splash/timeline.ts`，纯逻辑）：`splashDurations({ fast, reducedMotion, durationMs?, holdMs? })`、
  `startSplashTimeline({ durationMs, holdMs, getExternal, isSkipped, onFrame, onFadeStart, onComplete, clock }) → stop`。
- 画布（`splash/*`）：`renderSplashFrame(frame, progress, nowMs, labels)`；地平线几何 `horizonPoint / horizonTangent / traceHorizon`
  与线描（地标、草坪剪影、昆虫）留给后续 `HorizonProgressLine` / `BotanicalIllustration` 复用，不复制算法。
- Token：`styles/drone-tokens.css`（`--color-stream-*`、`--color-sun-*`、`--ease-editorial`、`--ease-growth`）。

## 系统设置（`settings/SettingsSheet`，V2 专用；三类：外观 / 模型提供商 / 关于）

- 挂载：`<SettingsSheet version={import.meta.env.DRONE_VERSION} />`（替代旧 `SettingsDialog`）；开合沿用 `useSettingsStore.open / openWith(category)`。
  旧分类经 `resolveSettingsTab(category) → { tab, moved? }` 落到分页：通用 → 外观（语言在外观里），模型 → 模型提供商；
  权限 / 插件 / 技能 / MCP / 知识库 / Zotero / 主机等挪去「技能与连接」，页面顶部说明去向（`moved`）。快捷键页已删（V2 不接快捷键，T726）。
- 排版原语（`settings/parts.tsx`，各分页只拼这些）：`PanelHeader / GroupLabel / Rows / SettingRow({ title, hint?, control?, children? })`、
  `Segmented({ value, options, onChange, label })`、`Select(...)`、`StatusChip({ tone: "ok" | "idle" | "err" | "working" | "warn" })`、
  `StreamBar({ active })`（2px 流光，只在检测 / 检查更新时出现）；样式 `settings/settings.css`（`v2-set-*`）与 `settings/decision-model.css`（右上角常驻 `V2Button` 关闭按钮 `.v2-set-close`，统一 `var(--radius-md)` 8px 圆角，挂在 `.v2-set-sheet` 壳体上不随右侧滚动，`13px CloseIcon` + 「关闭」 + `ESC` 键帽，`data-testid="v2-settings-close"`）。
- Jev 决策模型（`settings/DecisionModelSection` + `settings/DecisionModelFields` + `settings/DecisionCorpusCard` + `settings/decision-model-form.ts` + `settings/decision-model.css`，挂在 `ProvidersTab`「默认模型分配」与「接口端点与密钥」之间）：
  复用 `Rows / SettingRow / Switch / V2Button / FilterPillGroup / MetaTag / StatusChip / StreamBar / EditorialModal`、`askConfirm` 与 `pushToast`，对接桌面独占契约 `getPi().getDecisionModelSettings / saveDecisionModelSettings / setDecisionModelApiKey / clearDecisionModelApiKey / testDecisionModelConnection / getDecisionCorpusStats / exportDecisionCorpus / clearDecisionCorpus`；
  仅配置 TypeSafe API 密钥与总开关（官方端点 `https://api.typesafe.ai/v1/`、滚动别名 `jev-latest` 与超时内部写死，严禁新增独立裁判模型选择器）；展开区展示 6 个独立科研决策点开关（目录归类、提问路由、例行筛选、召回门控、粗召精排 Top-3、回合后记忆/知识沉淀）与底部「本地脱敏语料采集」卡片（默认关，展示 `总条数 / 含裁判 / 含行为回填`、全量/开源行为子集 JSONL 导出与经 `EditorialModal` 二次确认的清空动作）；文案在 `settings-provider-models.{zh,en}.ts`（`settings.v2.modelPicker.decisionModel.*`）。
- 外观：主题 `useThemeStore.setMode`；语言 `useI18nStore.setLanguage`；启动动画节奏 `getSplashPreference / setSplashPreference`
  （`"auto" | "full" | "fast" | "off"`，`splash.ts`；旧开关值迁移为 `off`）；首页草坡线与四档字号 `useV2Prefs`
  （`settings/v2-prefs.ts`，localStorage `drone.v2.prefs`：`{ homeHorizon, uiFontScale: FontScale, codeFontScale: FontScale }`，仅含旧 `readerFontSize: 14 | 15 | 16` 时在 `parseV2Prefs` 无感迁移至 `sm | md | lg`），
  外观页以两行独立四档 `Segmented`（「界面与正文字号」「代码字号」）统一控制，
  `useApplyV2Prefs()` 在 AppV2 把它们落到根节点：`data-home-horizon` 控制 `.v2-home-meadow`，`uiFontScale` 同步驱动 `--v2-ui-font-size`（`13–16px`）与 `--v2-reader-font-size`（`14–17px`，默认 `md` 保持 `15px`），`codeFontScale` 驱动 `--v2-code-font-size`（`12–15px`）。
- 模型提供商：主推理模型 = 新任务默认（`loadDefaultModel / setDefaultModel`，没有进行中的会话时走 `setCurrentModel`，否则只写 ui-state）；
  轻量摘要模型 `getPi().getSummaryModel / setSummaryModel(provider/model | null)`（后端用于会话记忆摘要，不进公开 `ModelPrefs`）；
  搜索模型 `getPi().getSearchModel / setSearchModel(provider/model | null)`（读写共享 `settings.json` 的 `pi-research.searchModel`，清空回落 `deepseek/deepseek-flash`）。
  提供商行 `ProviderRow({ provider, onEdit })`：厂商图标复用 `ProviderVendorIcon`（`.v2-prov-icon` 去框只留线描），状态 `providerStatus(provider, testResult)`；
  连通检测 `checkProvider(id)`（`provider-checks.ts`：结果沿用 store 的 `testResults`，界面实测往返 ms 存 `useProviderChecks.latency`），
  `checkPhase(result)` → 进行态（「正在检测连通…」+ `StreamBar`）/ 完成态（绿点按 `--ease-growth` 点亮 + 一圈光晕，「连通正常 · 模型 已回复 · N ms」）/ 失败（原因 + 「编辑」升为主按钮）。
  编辑 `ProviderEditor({ provider | null, onClose, onSaved(id) })`：弹窗卡片模板 `EditorialModal`（`leadingMark` = 厂商图标，`badgeText` 官方 / 自定义），
  表单纯逻辑 `provider-editor.ts`（`editorMode / initialForm / canSave / toCustomInput / apiOptions`）；官方 = `setProviderBaseUrl`（空端点回官方、空密钥不改）+ 移除密钥 `removeCredential`；
  自定义 = `addCustom / updateCustom`（ID 锁定）+ 删除 `removeCustom`（模型配置已由三轮 T806c `ProviderModelPicker` + `ModelInlinePanel` 替代旧 `ModelRowsEditor`）；危险操作先 `askConfirm`；保存后关弹窗并 `checkProvider`。
  「添加提供商…」= 官方提供商或「自定义兼容端点…」，都进同一个编辑弹窗；订阅型未登录显示「登录」（`startProviderLogin`，`LoginDialog` 随页挂载；`LoginDialog` 统一复用 `EditorialModal.actions` 标准底部动作并默认聚焦主按钮，且 `error` / `statusLine` / `authUrl.instructions` / `prompt` / `infoLinks` 全部走 `localizeRuntimeMessage` 双语映射）。
- Google AI Ultra（Pi SDK `1.9.0` 原生 `google-ai-ultra`）沿用同一组提供商积木：`ProvidersTab` 传递 `ProviderInfo` 给 `OAuthQuickBar({ providers, onLogin })`、`ProviderRow({ provider, onEdit })` 与 `ProviderEditor({ provider, onClose, onSaved })`；登录动作走 `startProviderLoginAndCheck(provider)` → `useProviderLoginStore.startProviderLogin` → 原生 Pi OAuth / 凭据，不新增邮箱字段。
- `provider-editor.ts` 的 `isPureOAuthProvider` 将 Google AI Ultra 作为纯 OAuth；`ProviderAuthCard` 与 `ProviderRow` 复用 `ProviderVendorIcon`、`StatusChip`、`V2Button` 和双语 provider label，已连接态不显示 `authLabel`。登录弹窗仍由页面级 `LoginDialog` 使用 `EditorialModal`，模板和 props 与其它 Pi OAuth 提供商一致。
- `provider-model-sync.ts` 将 `google-ai-ultra` 作为本地目录提供商跳过上游 `/models` 请求，模型白名单仍由 `useSettingsStore.modelPrefs` 管理；订阅额度选择只接受当前 provider ID 匹配的分组，不把 Google AI Ultra 映射为 Antigravity 5h / 7d 额度。
- 关于：`WordmarkLockup size="compact"` + `AboutHorizonVignette` 静态地平线小景，下分三组 `<GroupLabel>` + `<Rows>`：
  1. **应用更新**（`groupUpdates`）：当前桌面端双版本展示（运行核心版本与来源 `内置 / 热更新` + 不可变壳体 `shellVersion` + Electron/平台架构）+ `updateAction(state, appInfo, t)` 按钮；「核心更新空闲自动重启」开关（复用 `v2/primitives` `Switch`，读写 `UiState.desktop.autoRestartCoreUpdate`，默认开）；仅 macOS（`info?.platform === "darwin"`）显示 `HomebrewUpgradeRow`（`settings/HomebrewUpgradeRow.tsx`：调用 `getPi().upgradeHomebrewShell()` 一键升级壳体，升级中禁用并显示 `StreamBar`，`needsRestart` 时切换为「立即重启」走 `installUpdateWithGuard(askRestartConfirm)`，未装 Homebrew 或失败时附带白名单 `https://github.com/Gyoungwe/Drone/...`「前往下载」按钮）。
  2. **运行环境**（`groupRuntime`）：`PiKernelRow`（`MetaTag` 展示 SDK 版本）+ `AntigravityRow`（本机运行时识别与手动更新）。
  3. **关于与隐私**（`groupPrivacy`）：内置昆虫助手编队（`MetaTag`）+ 本地优先与数据去向（`StatusChip tone="ok"` 无框指标）。
- 提示：每次改动用提示条模板 `pushToast("info", "settings.v2.saved", detail)`。

## 研究输入框（`blocks/ResearchComposer`）

- 挂载：`<ResearchComposer submitLabel? />`（默认「开始研究」；运行中变「排队」，@ 子智能体时变「派发」），首页放在 `MeadowLine` 之上。
- 结构：1px 细边卡片 → 正文（输入框部件）→ 细线分隔的底栏：左 `ComposerChips`（项目 · 主助手 · 权限），右 模型（`RunConfigPicker`）· 回形针 · 停止 · 主按钮。
- 芯片（`ComposerChips.tsx`，菜单走菜单模板）：项目 `buildProjectChoiceMenu(cwd, choices, t)`（仅新任务可改，已开始的任务锁定并提示「移动到项目」）；
  主助手 = 名册 `main` bot，显示「昆虫 · 主助手」，点开 Bot 页；权限 `buildPermissionMenu(mode, onPick, t)`（默认 / 完全放行，带说明，只作用于当前会话）。
- 回形针：`pi.pickPath("file", cwd)` → `files.attachPath(path)`（项目内转 @ 相对路径，项目外复制进会话附件区）。
- 窄宽度（侧栏打开 / 非全屏）：底栏永远一行，芯片与模型名先收缩成省略号；卡片是 `container-type: inline-size`，宽度 ≤520px 时芯片只留图标（`title` 给全名）。

## 会话页（`blocks/ConversationBlock`）

- 路由：`resolveV2Route("chat", showEmpty=false)` → `{ kind: "conversation" }`（会话有消息即显示会话页）。
- 本轮模型（`conversation/process-model.ts`，纯函数）：`deriveRun(segment, waitingTitle?) → RunModel { steps, state, progress, doneCount, headline?, artifacts }`；
  步骤 `ProcessStep { id, kind, verb, tool, target, status, startedAt?, endedAt?, detail, output }`，`kind` 为原型 9 类（`stepKindOf(toolName, args)`），
  `state: "running" | "waiting" | "done" | "stopped" | "error"`，进度 `estimateProgress(state, done, active, total)`（运行中 <1，完成 = 1，停止 / 出错 = 完成步数 / 全部步数），产物 = `deliver_files` 交付文件。
- 数据接线：`useConversationRun(sessionId)`（与消息流同一管线 `buildChatRows → groupProcessRows` 取最后一个过程段）、`useWaitingTitle(sessionId)`（系统授权框标题 > 待批权限「动作 · 对象」> 提问）。
- 系统授权框（插件任务授权，决定只在系统对话框里做）：主进程 `app:hostPromptEvent { open, title }` → `useHostPromptStore`（`conversation/host-prompt.ts`，`ConfirmLayer` 挂 `useHostPromptBridge()`），开着时本轮显示「等你定」并提示去系统对话框确认。
- 过程块 `<ProcessBlock run onInspect? />`：一行摘要 + `2px` 进度线（运行中流光动画 `v2-progress-shimmer`，点开展示带 `StepKindChip` 徽标的步骤列表）；等待决定或出错时合并为单条 `<DecisionStrip />` 提示条。
- 出版物排版（`conversation/conversation-prose.css`、`components/chat/chat-markdown-cards.css`）：H2 下划线、卡片化 Markdown 表格（`ChatTableBlock`，包裹 `markstream-react` `TableNode` 并附右上角共享 `<CopyButton />` 复制 GFM 表格）、代码块常驻语言标题与右上角共享复制图标按钮（`ChatCodeBlock` + `<CopyButton />`）、引用块左侧竖线。
- 交付产物 `<DeliverablesSection files sessionId confirmTrash? defaultLayout? />`：支持「卡片 / 清单」切换，提供预览、系统打开与全部打开。
- 底部状态行 `<V2TurnFooter timing? usage? running replyText? onOpenContext />`：左侧紧凑无框小图标按钮组——「文件与上下文」（`PanelRightIcon` + 共享 `Tooltip` `side="top"`）与「复制正文」（共享 `CopyButton`：`CopyActionIcon` / `CopyCheckIcon` + `Tooltip`），右侧可点击切换的等宽耗时 · 缓存命中 · 费用。
- 右侧栏（挂载在 `WorkbenchShell` 的 `side` / `sideHeader`）：`<SidePaneContent ... />` 无标题单栏（T804a，见下文「本批共用积木」的 `SyncPanel`）；点链接时切为预览（`ResourceSidebar` + `PreviewPaneHeader`）。
- 上下文 `<ContextView />`：`memory` 与其余分项同层显示在 `v2-ctx-list` 中，通过独立语义色 `.tone-memory`（`--color-accent`）与提示词/工具/对话区分（同时作用于行色块与顶部进度条分段），均支持按需取原文与未受信任脱敏提示。
  数据 `useContextBreakdown(sessionId)`（`hooks/use-context-usage.ts`，与 `useContextUsage` 共用 `CONTEXT_REFRESH_EVENTS` 七种事件刷新，不轮询）→ 宿主 `getContextBreakdown(sessionId): ContextBreakdown`；原文 `getContextSegment(sessionId, segmentId): ContextSegmentText`（已按 `redactRecall` 脱敏；单段文字最多 50,000 字符、图片总数据最多 2,000,000 字符且最多 8 张，`truncated` 表示有省略；`withheld` = 不受信任项目的记忆）。类型在 `@drone/shared` 的 `host-api/context-breakdown.ts`。
  类别 13 个：系统提示词 / 说明文件 / 记忆注入 / 技能 / 内置工具 / 扩展工具 / MCP 工具 / 用户消息（含上传的图片张数）/ 助手回复与思考 / 工具调用与输出 / 压缩摘要 / 自动压缩预留 / 空闲。三组色走语义 Token 混色：提示词类 = `--color-ink` 深浅，工具声明 = `--color-stream-mid`，对话 = `--color-stream-head`，预留斜纹、空闲留白。纯逻辑 `context-model.ts`（`formatTokens / segmentLabel`），样例 `fixtures/context-breakdown.ts`。文案 `message.v2.panel.ctx.*`（`i18n/sections/context-view.{zh,en}.ts`）。
  纯逻辑 `pane-model.ts`（`outputFolders / folderOf`），数据 `usePaneContext()`；行模板 `<TileRow icon name note? title? onClick? />` 供后续同类清单复用。
  `renderers: Partial<Record<StepKind, (step, run) => ReactNode>>` 供插件自定义步骤详情。过程块的流光线只在运行 / 等你定时出现。
- 文案：`message.v2.*`（种类、动作进行态 / 完成态、状态、同步栏）。


## Bot 设置（`bots/BotSettingsView`）

- 挂载：主区路由 `resolveV2Route("bots") → { kind: "bots" }`（侧栏「Bot」入口）。负责人设计稿 BotSettingsView，形象用自有 `BotAvatar`（insect-art + 来源角标 D/U/P）。
- 数据：名册 `useBotsStore`（`load(cwd) / select(key)`）；详情与保存 `useBotDetail(row, cwd) → { detail, saving, save(patch) }`（`bots/use-bot-detail.ts`，digest 变化重读）。
- 动作（`bots/bot-actions.ts`）：`botEditability(bot) → "copy-on-write" | "editable" | "read-only"`（自带首改先 `copyBuiltinBot`，项目里带的只读）；
  `draftFromDetail(detail, patch)`（不在 patch 里的字段沿用详情：定时任务、工作方案、定义里的模型、启用 / 记忆 / 权限）；`saveBotPatch / restoreBuiltinBot（删掉覆盖自带的用户版）/ createBot`。
  `BotPatch` = name / description / prompt（soul.md 正文）/ tools / avatar / memory / enabled / memoryAccess / permission。
- 分区（`bots/BotSections.tsx`，复用设置页排版原语 `GroupLabel / Rows / SettingRow / Segmented / Select`）：基础信息与模型（模型 = 按名字的偏好 `setSubagentModel`）、
  soul.md（失焦才保存；`fileAction("openInEditor", path)`）、记忆访问（全局 / 项目各 off / read / readwrite + 要点默认层）、执行权限（ask / full，full 显示提醒）、定时任务与工作方案只读摘要。
- 内置工具（`bots/CapabilitySection.tsx`）：Bot 自己定义的 `tools`，放在页底，默认折叠成一行淡字（`.v2-bot-fold`）；展开后按 `bot-tools` 用途分组筛选与移除，
  「从宿主选择」= `EditorialModal` 勾选清单。技能 / 连接 / MCP / 插件的安装与分配只在「技能与连接」页。
- 新建（`bots/CreateBotModal.tsx`，`EditorialModal`）：形象 + 名称 + 职责，正文按 `bots.v2.soulDraft` 起稿；删除自定义走 `askConfirm`；待确认定义显示确认条（`approveBot`）。
- 后端字段（`shared/host-api/bots.ts`）：`enabled`（停用不派发、定时不触发，主 bot 不可停用）、`memoryAccess: { global, project }`、`permission: "ask" | "full"`（full 仍询问不可逆 / sessionOnly / bot 定义确认）。

## 技能与连接（`skills/SkillsView`）

- 挂载：主区路由 `resolveV2Route("skills") → { kind: "skills" }`（侧栏「技能与连接」）。负责人原型 SkillsAndConnectionsView，单栏 820px：
  `PageHead`（标题 + 「从 URL 添加」「添加插件」）→ `Toolbar`（已安装 / 精选推荐分段 `v2-set-seg` + 计数、搜索、按 Bot 筛选）→
  `CategoryBar`（细线下划线：全部 / 技能 / 连接 / MCP / 插件 + 计数；Bot 内置工具不在本页列出）→ `StreamBar`（读取中）→ `CapabilityList`（「全部」下按节标题分组）。积木在 `skills/SkillsParts.tsx`。
- 数据（`skills/use-skills-data.ts`，只复用现有 store / 宿主调用）：技能 `useSettingsStore.skills`、技能源 `listSkillRepositories`、
  MCP `getMcpConfig / getMcpStatus`（+ `onMcpEvent`）、连接器状态 `getZoteroStatus / getInstitutionalStatus`、插件 `useCatalogStore.configuredPackages`、名册 `useBotsStore.load(cwd)`。
- 行模型（`skills/capability-items.ts`，纯函数）：`buildInstalled(sources, language, t) → CapItem[]`
  `{ id, category, name, type, description, assign: Assignment | null, noStrip?, warn?, address?, config?, remove?, briefInput?, brief? }`；`filterItems / countByCategory / assignContext`。
  推荐 `buildRecommended(mcpConfig, catalog, configured, language) → RecItem[]`（MCP 预设 `addMcpPreset` + pi.dev 目录扩展包 `installCatalogPackage`，已装标「已添加」）；扩展包「添加」先用确认弹窗模板显示包名 · 版本 · 来源与同进程说明（`plugin.installTitle` / `plugin.inProcess`），确认后精确装显示的那一版（`installCatalogPackage(name, version)` → `npm:<名>@<版本>`）。
- 点亮即分配（`skills/assignment.ts`，纯函数；写回走 `getPi().getBot` → `saveBotPatch`，自带的先复制成用户版，项目 bot 只读置灰）：
  技能 → `skills`（子 bot 缺省或空 = 无；主 bot 缺省 = 全部，熄灭写「全部技能名 − 它」；scout 不出现）；
  MCP → `mcpServers`（缺省或空 = 全部；熄灭写「全部服务名 − 它」；最后一个不可熄灭，按钮置灰并提示）；
  连接 → `BOT_CONNECTOR_SPECS` 的工具组（含任一即亮，点亮加整组，熄灭去整组；WebDAV 跟随知识库，不出点亮条）；
  插件 → 第三方 Pi 包（npm / Git / 本地）按包名（`pluginName`：Git / 本地取安装记录的 `packageName`，npm 取包名，都没有用 source）写 `extensions`，
  语义同技能（子 bot 缺省或空 = 不加载第三方插件，与原来相同；主 bot 缺省 = 全部，熄灭写「全部第三方插件名 − 它」；scout 不出现）；
  宿主内置 / 第一方插件（`isHostPlugin`：`@gyoungwe/*`、内置包名）不受名单管，不出点亮条，注「宿主内置插件，所有助手可用」（`noStrip: "builtin"`）。技能源不出点亮条。
  `AssignContext = { skillNames, extensionNames, mcpNames }`。
  `isLit / blocksUnlight / assignmentPatch / stripBots / bulkTargets / allLit`；「全部」= 点亮所有未亮的可改 bot，全亮时全部熄灭。动作与提示在 `skills/skill-actions.ts`（`toggleAssignment / toggleAll / openBot / removeCapability / installRecommended`）。
- 行（`skills/CapabilityRow.tsx`）：名称 + 等宽类型 + 警示胶囊（需配置 / 未检测到 Zotero / 技能源有更新）+ 说明；右侧点亮条（`BotAvatar size=24`，灰度 = 未分配）+ 跳转 Bot（`select(key)` + `setView("bots")`）+ 自定义技能源行内「检查更新 / 更新」（`checkSkillRepository` / `updateSkillRepository`）+ 管理 / 配置 / 收起；
- 官方研究技能包操作行（`skills/OfficialResearchPacksBar.tsx`，复用 `v2-cap-item` / `v2-cap-row` / `v2-cap-btn`）：挂在「已安装」全部与技能分类顶部，绑定 `useResearchSkillUpdateStore`（`getResearchSkillStatus` 只读本地状态不联网；显式点击触发 `checkResearchSkills` / `updateResearchSkills`，安装至 `<agentDir>/skills/research-packs/{nature,scientific}` 并刷新列表）。
  行内抽屉：只读地址、卸载（技能源 `removeSkillRepository`、插件 `removeConfiguredPackage`）或停用 / 重新启用 MCP（`setMcpServerEnabled`），先 `askConfirm`；MCP「打开配置文件」；连接器「打开配置」= 现有面板
  （`ConfigPanelModal`：Zotero / 机构访问；WebDAV → `openWith("knowledge")`）。其它页发来的 `capabilityDrawer` 请求落到对应分类或面板。
- 从 URL 添加（`skills/AddFromUrlModal.tsx` + `url-install.ts`，`EditorialModal`）：单个 SKILL.md → `previewSkillUrl` 核对名称 / 说明 / 实际地址 / SHA-256 →
  `addSkillRepository({ kind: "url", source, license, sha256 })`；Git 技能源 → `addSkillRepository({ kind: "git" })`；MCP 清单 → `previewMcpManifest`（完整命令或地址、SHA-256、同名冲突）→ `addMcpFromManifest(url, sha256)`。技能必填许可协议，装完 `restartForResearchSkillsWithGuard()`。
- 添加插件（`skills/AddPluginModal.tsx` + `plugin-install.ts`）：来源分段 npm 包 / Git 仓库 / 本地目录；npm → `latestPackageVersions([name])` 读出将装的版本，确认后精确安装这一版 `installCatalogPackage(name, version)`（之后的「更新」仍取最新版）；
  Git（https / ssh + 可选分支标签）/ 本地（绝对路径或 `pickPath("directory")`）→ `getPi().previewPluginSource(request)` 核对包名版本、扩展、技能、依赖、文件量、
  Git 提交或内容 SHA-256、同名冲突 → `installPluginSource(request, preview.integrity)`；宿主的拒绝（内容已变、Drone 自家包名）原样显示。
  三种来源都先显示包名 · 版本 · 来源，再显示 `plugin.inProcess` 说明（同进程运行、可用网络 / 文件 / 子进程，确认一次后联网不再逐次问，K5）。
  已装列表按 `listPluginSources()` 的 `installPath` 对上 `configuredPackages` 的 source，显示来源与提交；卸载仍是 `removeConfiguredPackage(source, scope)`。
- 资源简介薄层（`brief-inputs.ts` / `brief-store.ts` / `BriefEditor.tsx`）：有未过期的中文简介就作为行说明，原文放进悬停 `title` 与管理抽屉；
  页面读完各来源后 `open`：缺的、过期的按 6 条一批在后台调轻量摘要模型（`StreamBar` + 进度小字，不挡页面）；没设轻量摘要模型（`unavailable`）或一整批失败就停。
  抽屉里可改写（来源记为用户，模型不再覆盖）；清空保存交回模型。安装流程（URL 技能 / Git 技能源 / MCP 清单 / 插件 / 推荐扩展）成功后直接 `enqueue` 新资源。
  连接器与宿主工具本来就是宿主写的中文说明，不生成。存储 `<agentDir>/drone/drone-resource-briefs.json`；技能按名称 + 说明判过期，技能源 / MCP / 插件只按名称。
- 模板：弹窗卡片 `EditorialModal`、确认弹窗 `askConfirm`、提示条 `pushToast`、设置排版原语 `Segmented / Select / StreamBar`、资源简介薄层；样式 `skills/skills.css`（`v2-cap-*`），文案 `skillsConnections.v2.*`。

### 连接器配置页（`skills/ConfigPanelModal` → `ZoteroCredentialPanel` / `InstitutionalPanel` / `KnowledgeVaultPanel`，T750 / T818）

- 模板：外壳复用 `EditorialModal`（弹层正文），行用 `settings/parts` 的 `Rows / SettingRow / Segmented / StatusChip`，按钮 `v2-cap-btn`（主按钮加 `is-primary`）。
- Zotero：`getExtensionCredentialStatus()` 取 `{keychain, webdavOrigins, zotero}`；`saveZoteroCredential(input | null)` 写入或忘记（只发填了的字段，空表单不提交；`null` = 删除）。密钥只写不读，页面只显示已保存 / 未保存；没有系统钥匙串时保存按钮禁用并提示扩展改用自己的设置或环境变量。宿主据此应答 `pi-research:credential`（带包品牌、唯一应答）。
- 机构访问：`getInstitutionalStatus / saveInstitutionalConfig / openInstitutionalLogin / clearInstitutionalSession`；纯函数 `institutionForm(status)` 把已存配置转成表单。
- 知识库 Vault 与 WebDAV（`KnowledgeVaultPanel({ onSaved?, onClose? })` + `WebdavCredentialRows`）：接入 `getKnowledgeVaultConfig / saveKnowledgeVaultConfig / pickDirectory / formalKnowledgeVault`，支持研究库形态（`profile: hybrid | project | literature`）、Wiki 审核策略（`reviewMode: automatic | strict`）、导航骨架 Create-Only 一键补齐（`knowledgeAct({ action: "initSkeleton" })`）、保存后显式 `knowledgeAct({ action: "resetHost" })` 即时生效，以及 WebDAV 凭据（`saveWebdavCredential / clearWebdavCredential`）与「前往知识页整理」快捷跳转。`SkillsView` 与 `capabilityDrawer === "knowledge"` 均直达此面板，不再跳回设置页死循环。

## 日程（`schedule/SchedulePage`）

- 挂载：主区路由 `resolveV2Route("schedule") → { kind: "schedule" }`（侧栏「日程」）。负责人设计稿 ScheduleView，单栏 820px，页壳 / 工具条 / 行 / 按钮沿用技能页（`v2-cap-*`）：
  `PageHead`（标题 +「新建日程」）→ `Toolbar`（日历 / 列表 / 运行记录分段 + 计数、搜索、按 Bot 筛选）→ `StreamBar`（读取中、试跑中）→ `BackgroundNotice`（V2 `InlineBanner`：后台开关关着时说明并给打开入口）→ 视图。
- 数据（`schedule/use-schedule-data.ts`）：日程 = 名册 `useBotsStore` 里各全局 bot 定义的 `schedule`（项目里带的不进宿主定时）；应触发时刻 `listUpcomingRuns`（月历窗 ∪ 之后 35 天，**按周分段查**：后端按时刻排序后截断 500 条）；
  运行记录 = `listDispatchEvents({ limit: 200 })` 里定时来源的结束行；`onDispatchChanged` 重读，定义的 digest / 启用变了重查时刻表。
- 行模型（`schedule/schedule-model.ts`，纯函数）：`ScheduleItem { key: "botId#index", botId, index, bot, entry }`（试跑、编辑、删除都按 bot + 第几条指向）；
  `scheduleItems / filterItems / filterHistory / monthGrid（周一起头 42 格）/ nextRun / historyRows（结束行 → { status: pass|issue|blocked|failed|interrupted|skipped|missed|rejected, startedAt, summary, handoffId?, manual } ）/ dayChips（过去 = 实际运行按结果着色，现在起 = 应触发时刻虚线）/ itemsOnDay / shortWhen / duration`。
- 视图：月历 `MonthGrid` + `DayHeader`（选中日：将要触发的日程行 + 当天已跑的记录，「在此日新建」起稿为每周那天）；列表 = 运行中 / 已暂停分组的 `ScheduleRow`；运行记录 `ScheduleHistory` / `HistoryItem`（「查看详情」= `RunDetailModal`：弹窗卡片里放旧界面的 `HandoffCard`）。
  `ScheduleRow({ item, next, last?, env: RowEnv })`：形象方框 `BotMark`（右下点 = 是否在跑）+ 名称 + 节奏胶囊（`scheduleRhythm(t, entry)`，与旧 `scheduleSummary` 同源）+ 项目胶囊 + 要做的事 + 执行者 / 下次 / 上次结果 `StatusTag`；右侧「立即试跑」「编辑」开关。
- 动作（`schedule/schedule-actions.ts`，写回走 `getBot` → `saveBotPatch(detail, { schedule })`，自带的先复制成用户版；`BotPatch` 已含 `schedule`）：
  `setScheduleEnabled / removeSchedule（先 askConfirm）/ saveSchedule(original | null, botId, entry)`（换 bot = 先追加到新 bot 再从原 bot 移除）/ `runScheduleNow` → 宿主 `runRoutineNow({ botId, index })`（只认主窗口主框架；和到点同一条分派队列，暂停的也能试跑）。
  试跑状态 `useRunNow(items)`：留痕里这条试跑（`triggerId` 含 `@manual-`）走到头才熄灭流光并提示。
- 编辑器（`schedule/ScheduleEditor.tsx` + `ScheduleFields.tsx`，弹窗卡片模板）：执行 bot 胶囊单选、名称、频率分段（每天 / 每周几 / 每隔几小时 / **每月几号**）+ 时刻与对应细项、项目 + 错过补做、要做的事；
  工具不单独配，注明「用该 bot 当前的工具与能力」（负责人定：按日程配工具先不做）。按月 = 后端 `frequency: "monthly", monthDay: 1–31`（croner `m h d * *`，没有那天的月份跳过）。
- 模板：弹窗卡片 `EditorialModal`、确认弹窗 `askConfirm`、提示条 `pushToast`、设置排版原语 `Segmented / StreamBar`、开关 `Switch`；样式 `schedule/schedule.css`（`v2-sch-*`，月历细线网格用 1px gap 露底色），文案 `schedule.v2.*`。

## 主机（`hosts/HostsView`）

- 挂载：主区路由 `resolveV2Route("hosts") → { kind: "hosts" }`（侧栏「主机」）。负责人原型 ComputeView：左栏主机目录 + 右侧单栏详情。
- 模板：左栏 / 右栏直接用 Bot 页的「左栏 + 详情」模板（`bots.css` 的 `v2-bot-view / v2-bot-rail / v2-bot-item / v2-bot-main / v2-bot-col / v2-bot-head`）；
  分组标题、状态标签（`StatusChip`，新增 `warn` 色调）、流光细线（`StreamBar`）沿用设置页原语；添加主机用弹窗卡片 `EditorialModal` + 新建 Bot 的表单样式；移除 / 中止走 `askConfirm`；结果走提示条。
- 数据：主机名册与作业 `useComputeStore`（`hosts / jobs / logsByJob`，启动时由共用 bootstrap 初始化）；本机负载 `useLocalEnv()`（`pi.hostEnvironment()`）。
- 纯逻辑（`hosts/host-model.ts`）：`hostTone(status)`、`localGauges(env)`（CPU / 内存 / 工作区磁盘，本机拿不到 GPU 不编造）、`gaugeTone(pct)`、
  `jobsForHost(jobs, hostId)`、`jobPercent(job)`（有任务计数才算）、`jobElapsed(job, now)`、`endpointLine / resourceLine / toolLine(host)`、
  `hostInputFromForm(form) → ComputeHostInput | null`（`user@host` 拆开，别名由地址生成，只允许字母数字 . _ -）。
- 动作（`hosts/use-host-actions.ts`）：`probeLocal / probeRemote(host)`、`add(form)` = `saveHost` 后立即 `probeHost`、`remove(host)`（确认后 `removeHost`）。
- 部件：`HostRail`（本地节点 / 远程服务器与集群 + 底部在线数）、`LocalDetail / RemoteDetail`（页头 → 实时负载或规格 → 环境与挂载 → 作业 → 移除）、
  `HostJobs`（状态标签 + 等宽元信息 + 运行中 2px 流光进度 + 日志 `loadLogs` + 中止）、`AddHostModal`（SSH / 调度集群、`~/.ssh/config` 一键填表、密钥文件只存路径）。
- 原型里暂不做的：「设为默认算力」（后端没有默认主机字段）、远程主机的实时 CPU / GPU 占用（`ComputeHost` 只有探测到的规格）、作业的「发起助手」（作业只记会话 id）。
- 文案：`panel.compute.v2.*`（`i18n/sections/compute-v2.*.ts`）。

## 知识与记忆（`knowledge/KnowledgeMemoryView`）

- 侧栏：`WorkbenchNav` 把「知识库」「记忆」合成一个入口「知识与记忆」（`workbench.nav.knowledgeMemory`），进整页而不开知识库弹层；不单列记忆。
- 挂载：`resolveV2Route("knowledge", _, layer?) → { kind: "knowledge", layer: layer ?? "knowledge" }`；旧入口 `"memory"` → 同一页的记忆层。别处跳进来用 `openKnowledgeFor(cwd, layer)`（`knowledge/memory-target.ts` 的 `useKnowledgeTarget { cwd, layer }`，离开知识与记忆页复位；记忆层看 `cwd ?? 当前会话目录`）。`<KnowledgeMemoryView initialLayer?: "knowledge" | "wiki" | "memory" />`。
- 负责人原型 KnowledgeWikiMemoryView：三层切换（知识库原料仓 + 阅读器 PDF / H5AD / CSV / MD，`[[词条]]` 高亮 ↔ Wiki 弹簧图谱 / 词条索引 ↔ 记忆），右侧检视栏（定义、双向链接、出处、关联记忆、固化）。
- 状态：`useKnView` → `{ data, nav, patch, derived, physics, cam, panning, actions }`；数据变更是 `kn-mutations.ts` 纯函数；图谱物理在 ref 里（`use-graph-physics`），逐帧循环只在图谱挂载时跑（`use-spring-loop`），`prefers-reduced-motion` 时停漂移与脉冲。
- 记忆层已接真实数据：`useMemoryLayer()`（`KnView.memory`）= 当前会话 `cwd` 下 `useMemoryPage`（`memoryEntries / listBots`，`create / edit / remove / undo / clear`）。文件型条目（全局、项目两层）由后端经 pi-core 库读写（`.pi/pi-core/memory`，改动记作用户），观察仍归宿主；提示条的「撤销」带 `MemoryUndoTarget`（`{ kind: "file", layer, revisionId }` 走 pi-core 记录，`{ kind: "observation", revisionId }` 走宿主记录）。
  本项目与全局两节，按页内搜索过滤；行 `MemoryRow`（标题 + 两行内容 + 类型 / 作者 / 时间 / 已改过 / 已沉淀 / 外部改动）；`MemoryEditor`（弹窗卡片模板：层、事实 / 判断、标题、内容）；
  改动后页内一行提示带「撤销」；清空本项目自动记录走 `askConfirm`（危险、不可撤销）。标签页计数 = 两层条目合计。
- 记忆层右栏预览与原地直编（T876b，`knowledge/{MemoryInspectorPane.tsx,knowledge-memory-inspector.css}` + `Inspector.tsx`）：
  - `MemoryRow` 增加拉伸非嵌套命中按钮 `.v2-kn-memory-hit`（`aria-pressed`、`data-selected`），点击任意记忆卡片即选中并自动展开 `WorkbenchShell` 右侧栏（含 960×640 非全屏与 390×844 移动端，同时保留顶栏 `SideToggleButton` 手动开关）；行内「改 / 删」与来源芯片置于 `z-index: 1` 且 `stopPropagation`。
  - `MemoryInspectorPane({ entry, memory, onPickSource? })` 复用 `StaticMarkdown`、`V2Button`（8px 圆角）、`Segmented`、`MetaTag`、`TrashButton` 与抽取自 `MemoryEditor.tsx` 的 `MemorySourcesEditor`，默认完整渲染 Markdown 正文/元信息/出处来源芯片（点击来源芯片打通左栏反查），点击「编辑」原地切换至 `field-sizing: content` 表单并保留 `sources` 调用 `memory.page.edit`，底部显示行列字数统计（`bots.v2.soulCount`）；空态及未绑定态不再输出 `[[]]`。
- 知识库与 Wiki 接 pi-knowledge 读话题与宿主受控管理动作（T818）：`useVaultData(setData)`（`KnView.vault` = `loading | unconfigured | ready{label, project, noteCount, vaultRoot} | error`）经 `window.pi.knowledgeRead({ query, input?, cwd })`（含 `tidyPlans / tidyFiles / tidyHistory`）取 `overview → graph + recentByCategory`，并经 `window.pi.knowledgeAct({ action, input?, cwd })`（受 `requireMainFrame` 保护）执行 `healthCheck`、`createTidyPlan`、`initSkeleton`（`dryRun: true/false`，Create-Only `flag: "wx"`）、`tidyApply / tidyMoves / tidyUndo`、`reviewApply / reviewReject / reviewUndo` 与 `resetHost`。
- 显式绑定与整理审核台（T818）：
  - 顶栏 `PageHead` 提供【绑定知识库 / 知识库设置】与【体检与整理审核】（附待处理 Wiki/整理数量徽标）按钮，工具栏 `VaultLabel` 升级为可点击胶囊按钮；
  - 未绑定态在 `KnowledgeList` / `WikiLayer` 展示 `VaultOnboardingCard({ onBind, onOpenTidyGuide })`；
  - `VaultBindModal({ onClose, onBound })` 支持选择已有目录、配置 `profile / reviewMode`、实时预览 Create-Only 导航骨架内容并一键接入；
  - `VaultTidyReviewModal({ onClose, onMutated, onOpenBind })` 用 `EditorialModal` + `Segmented` 提供三页签：`TidyPlanTab`（健康体检 + 生成只读整理方案 + 左栏文件勾选排除 & 建议移动对照 + 右栏 `DiffPreviewPane` 逐行 Unified Diff 高亮预览 + 分批原子写回）、`WikiReviewsTab`（Wiki 候选预览与采纳/驳回）、`VaultHistoryTab`（整理与 Wiki 写入历史聚合及一键撤销）。
- 用到的模板：`EditorialModal`、`Rows / SettingRow / Segmented / StatusChip`、提示条 `pushToast`、流光细线 `StreamBar`、按钮 `v2-cap-btn`。样式：`knowledge.css` + `knowledge-vault-ui.css`（全语义 Token）。文案：`memoryPage.v2.*`（`i18n/sections/knowledge-v2.*.ts`）。
- Jev 记忆沉淀提案卡与 Bot 派发反馈（Wave U1 / T868b / T916）：
  - `MemoryProposalBanner({ cwd?, compact?, onAccepted?, onCountChange? })`（`knowledge/MemoryProposalBanner.tsx`）与 `memory-proposal-actions.ts`（`persistAcceptedProposal`、`usePendingMemoryProposals`、`usePendingProposalCount`）：复用 `InlineBanner` + `V2Button`（8px）+ `MetaTag`，同时挂载在 `MemoryLayer` 与 `MemoryContextModule`，拉取 `listPendingMemoryProposals()`；卡片主体支持点击及键盘 `Enter`/`Space` 打开详情弹窗，操作区提供「查看详情」「忽略」「采纳到全局」「采纳到项目」（阻止冒泡）；采纳按 `memoryCreate` 写盘并做写后回读核验后回填 `accepted`，忽略仅回填 `rejected`。
  - `ProposalDetailModal({ proposal, projectCwd, sessionName?, busyTarget?, disabled, onClose, onAccept, onReject })`（`knowledge/ProposalDetailModal.tsx`）：复用 `EditorialModal`（`size="lg"`，浏览器 Top Layer 零压盖）、`Segmented`（预览 / 编辑切换）、`StaticMarkdown`（完整正文渲染，可垂直滚动不截断）、`MetaTag`（trace ID）与 `V2Button`（移动端 `>=44px` 触控热区）；编辑态支持微调标题与 Markdown 正文（`field-sizing: content`）并以修订稿落盘。文案：`memoryPage.proposal.*`。
  - `BotProposalCard({ details })`（`conversation/BotProposalCard.tsx`）：新增 `V2Button`「忽略」按钮；创建成功或忽略时若存在 `details.traceId`，静默回填 `resolveDecisionOutcome({ question: "bot-dispatch.v1", traceId, userAction: "accepted" | "rejected" })`；无 `traceId` 时静默跳过。文案：`bots.v2.proposal.{reject,rejected}`。

## 项目空间（`projects/ProjectsView`）

- 挂载：侧栏一级入口「项目空间」（`WorkbenchNav`，在「新任务」之后、Bot 之前，`ProjectsIcon`）与项目右键「打开项目空间」→ `resolveV2Route("projects") → { kind: "projects" }`。侧栏原有项目 / 会话树不变。
- 模板：Bot 页「左栏 + 详情」（`v2-bot-view / v2-bot-rail / v2-bot-item / v2-bot-main / v2-bot-btn / v2-bot-chips / v2-bot-input / v2-bot-form`）；设置页原语 `GroupLabel / Rows / SettingRow / Select / StatusChip`；新建用 `EditorialModal`，归档与保存 AGENTS.md 用 `askConfirm`，结果走 `pushToast`，常用 Bot 用 `BotAvatar`。样式 `projects.css`（抬头 / 摘要 / 页签）+ `project-sections.css`（分节 / 行 / 空状态），全走语义 Token。
- 部件：`ProjectRail({ rail, selectedCwd, root, total, onSelect, onCreate })`（进行中的课题 / 常驻空间 / 已归档 + 底部工作区目录与总会话数）；右栏 `ProjectHub` = 抬头（名称、阶段、简介、路径、默认算力、「在此项目新建会话」）→ 4 项细线摘要 → 子页签
  `ProjectOverviewTab`（只放课题研究会话：筛选 全部 / 进行·待回复 / 其余 + 搜索 `deriveSessions` + 折叠，行菜单 = 侧栏会话菜单；T804c 起中栏不再渲染 `ProjectDeliveries`，交付产物统一收敛在右侧辅助栏 `ProjectSidePane`「近期交付」）、`ProjectKnowledgeTab`（资料待接 + 项目记忆）、`ProjectConfigTab`（简介 / 阶段、默认主机、访达、信任、常用 Bot、`ProjectAgentsFile`、归档）；`CreateProjectModal({ hosts, busy, onClose, onCreate })`。
- 数据（`use-projects-view.ts`）：`useProjectsView()` = 侧栏同一份分组（`useSidebarSessionsData` → `arrangeProjectGroups`）+ 常驻日常空间 + 归档分组 + 选中项；`useProjectsLoad`（另读 `listAllSessions`，失败显示原因与重试）；
  `useProjectMemory(cwd)`（`memoryEntries`）、`useProjectDeliveries(ids)`（只汇总已加载会话的 `deliver_files`）、`useProjectBots(cwd)`（`useBotsStore.load`）；主机 `useComputeStore(selectHosts)`。
  `use-project-files.ts`：`useProjectTrustState(cwd)`（只读 `getProjectTrust`）、`useAgentsFile(cwd, trusted) → { state, replace }`（后端 `readProjectAgents`；状态 loading / untrusted / missing / tooLarge / error / ok）。
- 课题元数据适配层 `use-project-meta.ts`：`useProjectMeta(cwd)`（按项目读一次 `projectSpace.getProjectMeta` 进缓存，日常空间不读）/ `setProjectMeta(cwd, patch): Promise`（后端写后回读，失败抛出由调用方 `failToast`）；`migrateLocalProjectMeta()`（打开项目空间时把 T742 本机 `drone.v2.projects.meta` 一次性迁到后端，只补后端没有的字段，成功删本机、失败保留）。归档 `useArchivedProjects / setProjectArchived` 仍是本机偏好，不动项目名册。
- 纯逻辑 `project-model.ts`：`railGroups / withResidentDaily / pickSelected / filterSessions / countLive / projectDeliveries / projectScheduleCount / workspaceRoot / extOf`；动作 `project-space-actions.ts`：`enterSession / fileActionIn / archiveProject / createProject`（名册登记失败提示 `createFailed`；简介 / 默认主机等信任确认后再写）/ `saveProjectAgents(cwd, text, t)`（先确认，取消返回 null）。
- 如实降级：知识资料与 Wiki 数量 =「待接知识扩展」；交付只含本次已加载会话；AGENTS.md 已信任可在应用内编辑（≤64 KB，保存前确认「会读进每次会话的上下文」），未信任只读（不读正文），超限只给「用默认编辑器打开」；日常空间不存课题元数据；模板「即将支持」；默认主机与常用 Bot 只是课题标注。浏览只做只读查询，不弹信任窗、不写偏好；改信任走「复核信任…」→ `reviewProjectTrust`（TrustDialog）。
- **项目空间目录迁移（T909，`projects/MigrateProjectModal.tsx`、`projects/migrate-modal-store.ts`）**：
  - 共享契约（桌面独占，`DESKTOP_ONLY_CHANNELS`）：`projectSpace.previewProjectMigration(sourceCwd, targetCwd) → ProjectMigrationPreview` 与 `projectSpace.migrateProjectDirectory({ sourceCwd, targetCwd, moveFiles? }) → ProjectMigrationResult`。
  - 双入口：`ProjectConfigTab`「本地工作区目录」行 `<V2Button size="sm">迁移目录…</V2Button>` 与侧栏项目右键菜单 `buildProjectMenu`「迁移项目目录…」（经 `useMigrateModalStore` 触发，零改动 `AppV2.tsx`）。
  - 复用原语：`EditorialModal`、`V2Button`、`InlineBanner`、`StatusChip`、`MetaTag` 与原生 `<input type="checkbox">`（默认不勾选「同时迁移普通文件」）；未信任目标点击确认前先走 `ensureProjectTrust`；迁移成功后同步迁本机别名/隐藏（`useSidebarPrefs.migrateProjectPath`）与归档/元数据缓存（`migrateProjectLocalState`），刷新 `useProjectsStore.load()` 并选中 `targetRoot`。
- 文案：`workbench.v2Projects.*`（`i18n/sections/projects-v2.*.ts`）。


## 文献阅读（`literature/LiteratureView`，T799）

- 挂载：侧栏一级入口「文献阅读」（`WorkbenchNav`，在「项目空间」之后、Bot 之前，`BookOpenLinearIcon`）→ `resolveV2Route("literature") → { kind: "literature" }`；对话右栏 `ResourceSidebar` 预览本地 `.pdf`/`.md` 时提供「精读」按钮调用 `useUiStore.getState().openLiteratureReader({ path, title, page, cwd })` 一键跳转。
- 独立翻译模型：`useTranslationModelStore`（`literature/translation-model-store.ts`）统一封装 `getPi().getTranslationModel / setTranslationModel`（读写 `<agentDir>/settings.json` 下 `"drone".translationModel`），供 `settings/ProvidersTab` 第 4 行「文献翻译模型」与阅读器顶栏 `<TranslationModelChip />` 共用，双处实时同步；未配置时后端按 `translationModel → summaryModel → primaryModel` 三级回退。
- 共享精读与划词翻译核：100% 复用 `knowledge/{use-pdf-reader,use-reader-highlights,PdfNoteReader,ReaderHighlightBar}` 与新增 `literature/{use-inline-translation,TranslationPopover}`（64 条 LRU 缓存、`AbortController` 取消过期请求、`Escape` 关闭、2px `StreamBar`、术语双语芯片、存为项目记忆）；T804b 起译文经 `upsertAutoNote`（`use-literature-actions.ts`）按原文自动去重写入并展开右栏「译注与摘录」，不再手动「钉入右栏」，同时赋能「文献阅读」与「知识与记忆」阅读器。
- 外壳与伴读栏：`WorkbenchShell`（`defaultSideOpen`）+ `<LiteratureSidePane />`（译注与摘录按页码排序、点击跳页 + 伴读动作一键派发 `literature` Bot）。
- 内联「问蜻蜓」（T804b）：`startBotSession("literature", scopedCwd, { navigate: false, activateInMainChat: false })` 建会话但不跳离阅读页，对话在本页右栏 `<LiteratureDragonflyPane />`（`literature-dragonfly.css`）内联进行；独立文献（无项目）的 `scopedCwd` 归属 `~/.drone/daily`。样式 `literature/literature.css`（`v2-lit-*`），文案 `literature.*`（`i18n/sections/literature-v2.*.ts`）。

## 本批共用积木（T804a / T804c）

- 边栏拖拽调宽 `useHorizontalResize(opts)`（`v2/sidebar-prefs.ts`）：Pointer Capture 拖动 + 双击重置 + 方向键微调，宽度持久化为本机偏好，支持 `reclampOnWindowResize` 在窗口缩窄时按当前视口动态重算展示宽度而不覆盖宽屏偏好；`WorkbenchShell` 右栏（`260px–min(720px,40%容器宽)`）、`WorkbenchNav` 左栏（`196px–min(360px,25vw)`，`<940px` 自动折叠为 `56px` 图标轨）与 `ResizableRail`（`min–min(max,26vw)`）共用。
- 会话右栏 `SyncPanel`（无标题单栏，已移除「执行轨迹」页签）：依次「当前任务」`TodoChecklist`（实时 `todo`，`stores/transcript.ts` 派生；有链式派发时下接 `ChainTrajectorySection`）→ 交付产物 / 工作目录 `FoldersTree` → `<ContextView />`。
- 预览头 `<PreviewPaneHeader target onBack />`（`conversation/SidePane.tsx`）：`← 返回` + 单行省略产物名；切会话自动 `clearResourcePreview()`。
- Bot 右栏记忆直编 `BotSideMemorySection`（`v2/bots/BotSideMemorySection.tsx`）：复用 `MemoryEditor` 与 `memoryCreate / memoryEdit / memoryDelete`，行内「编辑 / 删除」+ 顶栏「新建 / 全部管理」。
- 日程结构化事件卡 `WaitEventCard` + `RescheduleWaitModal`（`v2/schedule/`，样式 `wait-card.css`）：提炼单行标题、长指令折叠后用 `<MarkdownRender />` 渲染；动作 `triggerWaitNowSchedule / rescheduleWaitSchedule / cancelWaitSchedule`（`schedule-actions.ts`，宿主 `triggerWaitNow / updateWait / cancelWait`；改时间走 `EditorialModal`，取消先 `askConfirm`）。

## Bot B2–B4 渲染端切流（T783b）

- **独立 Bot 会话与 `@bot` 切流（`v2/bot-session.ts`、`blocks/ComposerChips`、`bots/BotSettingsView`、`blocks/ConversationBlock`、`blocks/SidebarProjects`）**：
  - 草稿态助手状态：`useDraftBotStore { draftBotId, setDraftBotId, reset }`；启动独立会话动作：`startBotSession(botId, cwd?)`（调用 `window.pi.createSession({ ..., initialBotId })` 并切入会话页）；会话身份解析：`resolveSessionBot(botId, rows)`。
  - 芯片菜单：`buildBotChoiceMenu(selectedBotId, bots, t, onPick, onManage)`（复用 `ContextMenu` 菜单模板），挂在 `ComposerChips` 的 `BotPickerChip`；`BotSettingsView` 详情头新增「发起独立会话」按钮；非 `main` 会话在 `ConversationBlock` 顶栏、`SidebarProjects` 侧栏会话行与 `AssistantMessage` 助手头展示对应 `BotAvatar` 与名称。
  - `@bot` 切流：`use-composer-controller.ts` 直接从 `useBotsStore` 读已启用非主 bot；`use-composer-send.ts` 改发 `/bot ask <id> <task>` 进当前会话，不再走已退役的旧面板 `dispatchSubagents` 通道。
- **链式轨迹与 `handoff_report.steps`（`conversation/chain-trajectory.ts`、`conversation/ChainTrajectorySection.tsx`、`conversation/SyncPanel.tsx`、`components/bots/HandoffReport.tsx`）**：
  - 纯函数 `extractChainNodes(steps)` / `extractChainNodesFromRuns(runs, existing)` / `orderChainNodes(nodes)` 解析 `subagent` `details`（`runId` / `parentRunId` / `from` / `to` / `round` / `verdict` / `status` / `handoffId`）；`SyncPanel`「当前任务」下按父子缩进展示，点击「查看交接结论」复用 `EditorialModal` + `HandoffCard`。
  - `HandoffReportBlock` 渲染结构化 `report.steps`（`#n`、`done`/`skipped`/`blocked` 徽标与 `note`），并在 `stepsSummary.incomplete` 时显示缺失步骤警示条。
- **研究事项与「等你定」（`stores/items.ts`、`blocks/ItemsPanel.tsx`、`blocks/HomeBlock.tsx`）**：
  - `useItemsStore { items, waits, needsYouCount, loading, loaded, answeringId, load, answer, subscribe }` + 纯分组 `groupItems` / `armedWaitsByItem`（对接 `window.pi.{listItems,listWaits,answerItem,onItemsChanged}`）。
  - `ItemsPanel` 挂在 `HomeBlock`（无事项时安静收敛），按「等你定 / 进行中与等待中 / 已完成」分段；`needs_you` 展示 `doneMeans`、`ask.question`、快速选项（高亮 `recommended`）与自定义回复框；`waiting`/`in_progress` 展示 `waitingOn` 与 armed `waits`（`eventTopic` / `deadlineAt`）。
- **双向溯源记忆与 Bot 提议卡片（`knowledge/{MemoryLayer,MemoryRow,MemoryEditor,use-memory-layer}`、`conversation/BotProposalCard.tsx`）**：
  - `MemoryRow` 展示 `entry.sources` 溯源标签，点击触发同源反查；`MemoryLayer` 新增「按来源反查」条调用 `useMemorySourceSearch` → `window.pi.memoryFindBySource`；`MemoryEditor` 支持查看与增删 `sources`。
  - `BotProposalCard` 识别 `BOT_PROPOSAL_CUSTOM_TYPE`（`"pi-bots:proposal"`，挂在 `MessageItem` 与 `AssistantMessage`），展示草稿元数据、冲突提示与可折叠 Markdown 预览，确认创建调用 `window.pi.createBotFromProposal`（冲突走 `askConfirm` 弹窗模板），成功后刷新 `useBotsStore` 并提供「打开 Bot 设置 / 立即对话」快捷按钮。

## 二轮细修共用积木与接口（T805a–T805g）

- **统一内分栏拖拽容器 `ResizableRail`（T805a / T805g，`v2/shell/ResizableRail.tsx` + `sidebar-prefs.ts` + `sidebar.css`）**：
  - Props：`{ storageKey, defaultWidth, min, max, testId, ariaLabel?, className?, children }`，底层复用 `useHorizontalResize`（Pointer Capture 拖动、双击重置、方向键微调 + `localStorage` 持久化 + `reclampOnWindowResize` 随视口 `26vw` 重钳制，CSS `clamp(176px, var(--v2-rail-w), 32%)`）；`BotRail`、`ProjectRail`、`HostRail` 与 `SettingsSheet` 共用。
  - 会话去冗：`SyncPanel` 移除任务进度条（仅保留 `done/total` 计数），`ProcessBlock` 与 `V2TurnFooter` 移除耗时/上下文百分比展示。
- **文献阅读记录与目录导览（T805b，`v2/literature/{LiteratureTopbar,LiteratureOutlineBox,LiteratureTrailCards,use-reading-trail,passage-jump}`）**：
  - `useReadingTrail(paperKey)` 维护无悬浮弹窗的按序阅读记录（`#1, #2…`，含原文摘录、译文、页码与高亮关联）；`useLiteraturePrefs` 持久化 `[划词即译]` 与 `[译后高亮]` 开关。
  - `LiteratureOutlineBox`（原生 `<details>` 折叠）在右栏顶置「阅读目录」与「文章章节」（`literature-sections.ts`），点击记录或 `[跳至原文 ↵]` 经 `passage-jump.ts` 滚动至目标页并触发脉冲定位。
- **Bot 右栏文档、记忆排序与项目会话目录（T805c，`v2/bots/BotSideDocPane.tsx`、`v2/knowledge/MemorySortBar.tsx`、`v2/projects/ProjectSessionOutline.tsx`）**：
  - `BotSideDocPane({ target, onClose, ... })` 统一承接 `soul.md` 与记忆条目右栏预览/编辑/保存（共用 `DocShell` + `<MarkdownRender final fade={false} />` + `field-sizing: content`），中栏 `SoulSection` 改为超链接摘要行；记忆改动走 `useBotMemory`，soul 保存走 `saveBotPatch`。
  - `MemorySortBar`（复用 `Segmented`，状态 `memory-sort.ts` 持久化至 `localStorage["drone.v2.memory.sort"]`）提供按分组/时间/来源排序并展示条数徽标。
  - `ProjectSessionOutline` 提供时间分桶（进行中/今天/近 7 天/更早）与行内/右栏会话目录；读取顺序为已载入 transcript → `getSessionMessages` → `previewFile` 解析 `.jsonl`（`session-jsonl-toc.ts`）。
- **模型提供商重登、胶囊筛选与单模型配置（T805d，`v2/settings/{ProviderEditorForm,ProviderModelPicker}`；旧 `ModelConfigPopover` 已于三轮 T806c 替换为内联 `ModelInlinePanel`）**：
  - `ProviderRow` 对已配置交互登录提供商常显 `[重新登录]`；`ProviderModelPicker({ provider, onModelsAdded })` 读取 `useSettingsStore.modelPrefs`，提供四档胶囊筛选（供应商列表 / 仅所选 / 每系最新 / 仅看用量）、搜索、`全选/全不选` 与选中聚焦配置。
  - 原 `ModelConfigPopover` 浮窗已于 T806c 彻底移除，改为平铺于 `.v2-pm-chips` 正下方的 `ModelInlinePanel`（见下方三轮细修小节）。
- **技能上游仓库跳转与纯净预览（T805e，`v2/skills/{SkillPreviewPane,CapabilityRow,capability-items}`；T806d 进一步补齐行内真实仓库超链接与单技能更新）**：
  - 后端 `skill-repository-url.ts` 解析上游仓库 URL 与来源标签；`SkillPreviewPane` 展示来源仓库跳转按钮，移除中段冗余 Bot 分配与简介保存表单，直接渲染 `SKILL.md` 正文。
- **首页研究事项关闭、收起与跳转结果页（T805f，`v2/blocks/{ItemsPanel,item-navigation}` + `stores/items.ts`）**：
  - `useItemsStore` 新增 `closingId`、`panelCollapsed`（`sessionStorage` 持久化）、`closeItem(itemId)`（IPC `items:closeItem` 主帧守卫）与 `setPanelCollapsed`。
  - `ItemsPanel` 顶栏新增 `[收起 ×]`（收起态显示紧凑药丸条与新 `needs_you` 徽标），卡片新增 `[查看结果 ↗ / 进入任务 ↗ / 打开项目 ↗]`（`jumpToItemResult` 三级回退：会话+自动预览最新产物 / 仅产物预览 / 项目空间）与 `[关闭 / 移除]`（未结项走 `askConfirm`）；`MobileInboxView` 同步补齐。
- **非全屏窗口与全屏切换自适应（T805g，`main/window.ts`、`WorkbenchNav`、`WorkbenchShell`、`window-adaptive.css`）**：
  - 初始窗口 `computeInitialWindowSize(workArea?)` 按主显示器工作区 `86%` 留白计算舒适非全屏尺寸；原 `<980px`/`<1140px` 桌面浮层抽屉与 `ModelConfigPopover` 视口钳制已分别由三轮 T806a（全桌面 `>=640px` 同图层 `embedded` 三栏挤压）与 T806c（内联 `ModelInlinePanel`）替代。
  - `window-adaptive.css` 为 `.v2-convo-main` / `.v2-home` / `.v2-bot-main` / `.v2-cap-view` / `.v2-set-main` 启用 `container-type: inline-size` 与 `clamp()` 流体留白、`@container (max-width: 580px)` 2×2 KPI 与行内折行，以及弹窗/设置抽屉/引导框避让 macOS 红绿灯（`44px`）。

## 三轮细修共用积木与接口（T806a / T806c / T806d / T806e）

- **桌面端全尺寸左中右同图层挤压与三轨拖拽（T806a，`WorkbenchShell`、`WorkbenchNav`、`ResizableRail`、`useHorizontalResize`）**：
  - `WorkbenchShell` 在桌面端（`>=640px`）恒为 `data-mode="embedded"` 静态 flex 同平面挤压，彻底移除桌面端右栏浮层抽屉，仅 `<640px` 移动端保留抽屉；`WorkbenchNav`、`ResizableRail`（`38vw` 上限动态钳制）与 `WorkbenchShell` 右栏统一复用 `useHorizontalResize` 实现三道分栏指针拖拽调宽与视口重钳制。
  - **无页头壳层避让契约（T883 Opus 复核）**：`.v2-shell.is-headless.has-side:not(.is-side-open)` 暴露 `--v2-shell-toggle-gutter`（桌面 `44px` / 移动 `56px`），页内首行（`.v2-kn-head`、`.v2-cap-head`、`.v2-proj-switcher`）以 `padding-inline-end: var(--v2-shell-toggle-gutter, 0px)` 让位浮动开关；新无页头页面同样消费该变量，禁止写死 `44px`。窄窗（`<1040px`）右栏不经开关展开（受控 `sideOpen` 由 false→true，或宽窗缩窄）时与开关同语义收起左导航（#186）。`PopoverCard` 关闭态由原语 `.v2-popover-card[popover]:not(:popover-open) { display: none }` 硬隔离，消费者 `display` 只写在 `:popover-open` 下；触发器优先用原生 `popoverTarget`。
- **提供商内联模型测试/配置面板与上游同步（T806c，`v2/settings/ModelInlinePanel.tsx`、`ProviderModelPicker`、`stores/settings.ts`）**：
  - `ModelInlinePanel` 平铺于 `.v2-pm-chips` 正下方，承接单模型与已选模型批量连通测试、`Switch` 图片输入模型开关、`Segmented`/自定义输入上下文窗口覆写，彻底移除 `ModelConfigPopover` 弹出子窗与 `ModelRowsEditor`。
  - `useSettingsStore.syncProviderModels` 对接 `SettingsContract.syncProviderModels`（主帧守卫 IPC → `provider-model-sync.ts`）一键同步上游模型列表并保留现有启用与覆写偏好。
- **技能真实仓库超链接与单技能更新（T806d，`backend/services/skill-repository-url.ts`、`CapabilityRow`、`SkillPreviewPane`、`skill-actions.ts`、`main/skill-updater.ts`）**：
  - `skill-repository-url.ts` 结合 `realpathSync`、worktree `commondir`、`.skill-lock.json` 与 `repositories.json` 解析技能真实上游仓库，不再一刀切误标「用户自己」。
  - `CapabilityRow` 行内直接展示可点击的 `owner/repo ↗` 仓库超链接，并与 `SkillPreviewPane` 底部操作栏共享 `[更新]` 按钮（`updateSkillItem` → `PackagesContract.updateInstalledSkill` 主帧守卫 `skill-updater.ts`）。
- **Bot 页统一单条 `MEMORY.md` 总文档与实时行列字数（T806e，`v2/bots/{unified-memory-doc.ts,BotSideMemorySection.tsx,BotSidePane.tsx,BotSideDocPane.tsx}`、`backend/session-engine/harness/durable-memory-block.ts`）**：
  - `unified-memory-doc.ts`（`serializeUnifiedMemoryDoc / parseUnifiedMemoryDoc / diffUnifiedMemoryDoc / syncUnifiedMemoryDoc`）将全部记忆条目无损双向同步为单篇 Markdown 总文档 `MEMORY.md`。
  - `BotSidePane` 与 `BotMemoryDocCard` 并列呈现 `soul.md` 与单条总文档 `MEMORY.md` 摘要卡片；点击后由 `BotSideDocPane` 直接进入编辑态（只读项目 Bot 保持预览态，内置 Bot 首次保存先复制为用户覆盖版，不改写随包原件），底栏 `.v2-bot-doc-foot` 实时显示 `{lines} 行 · {chars} 字`；后端主/子会话经 `durable-memory-block.ts` 整块读取完整持久记忆并加固记忆生成链路。

## 生信科研升级批次共用积木与接口（T811ad / T812bc / T813ac）

- **技能页精选生信 MCP 预设与非生信默认收起（T811ad，`v2/skills/`）**：
  - 新增 6 大生信精选 MCP 预设（BioMCP / ToolUniverse / PubMed MCP / Jupyter MCP / R mcptools / Galaxy MCP），同步接入 Apache-2.0 Office 四技能、`nature-skills`、`openai-bio` 与 `bioskills` 锁表。
  - 非生信通用与开发辅助技能（22 项）采用原生 `<details>`/`<summary>` 默认折叠收起，减少主列表噪声。
- **主机页：生信环境一键体检 & 长作业监控右栏（T812bc，`v2/hosts/{EnvironmentDoctorCard,ComputePipelineDrawer,HostJobs,HostsView,env-and-jobs.css}`）**：
  - **新增积木**：`EnvironmentDoctorCard`（4 组本机/远程生信工具链就绪度体检网格 + `~/.drone/envs/` 隔离微环境徽章与受控一键初始化区）、`ComputePipelineDrawer`（挂载于 `WorkbenchShell` 同图层 `side` 插槽的长作业详情与实时滚动日志流监控台，桌面端挤压排版无浮动遮罩）、独立样式表 `env-and-jobs.css`（全语义 Token + 原生 `<progress>` 自定义样式）。
  - **Props / Store / 动作函数**：
    - `EnvironmentDoctorCardProps`: `{ mode: "local" | "remote"; env?: HostEnvironment | null; host?: ComputeHost; loading?: boolean; onRefresh: () => void }`；调用 `getPi().bootstrapBioEnv({ envName, manager })`（仅在 `~/.drone/envs/<envName>` 隔离初始化）。
    - `ComputePipelineDrawerProps`: `{ job: ComputeJob; host?: ComputeHost; onRefresh: () => void }`；读 `useComputeStore(s => s.logsByJob[job.id])`，动作调用 `useComputeStore.getState().{loadLogs,refreshJobs,cancelJob}`。
    - `HostJobs` 新增受控选中 props：`host?`、`selectedJobId?`、`onSelectJob?`、`onRefreshJobs?`，展示阶段徽标、调度器（Local/SSH/Slurm/PBS）、耗时、峰值内存与原生 `<progress>`。
  - **复用模板与 MWG**：`WorkbenchShell`（`side` / `sideHeader` / `sideOpen` / `onSideOpenChange`）、`GroupLabel`、`StatusChip`（`v2/settings/parts`）、`askConfirm`（初始化与取消确认）、`pushToast`；原生 `<progress>`（`appearance: none`、`overflow: clip`、`prefers-reduced-motion`）与 `role="log" aria-live="polite"`。
- **工作台：生信方案审批、四位一体证据溯源与上下文预算护栏组（T813ac，`v2/conversation/{StudyPlanGateCard,ClaimEvidenceInspector,provenance-inspector-model,ContextView,context-model,BiosafetyFallbackBanner,phase4-workbench.css}`）**：
  - **新增/升级积木**：
    - `StudyPlanGateCard`（`<StudyPlanGateCard details />`、`parseStudyPlanDetails`、`extractStudyPlansFromTools`）：挂载于 `AssistantMessage`，解析 `evidence_freeze_plan` / `study_plan_freeze` 与 `pi-evidence:study-plan`，自动标示 `n < 3` 功效告警，提供 `[确认冻结开跑]` 与 `[微调方案]`。
    - `ClaimEvidenceInspector`（`<ClaimEvidenceInspector chains? />`、`useProvenanceChains`）+ `provenance-inspector-model.ts`：以同平面右栏 `<Fold>` 挂载于 `SyncPanel`，合并工具结果与 `.pi/drone/inquiry/provenance-graph.jsonl` 展示四级双向证据链（断言 ↔ 胶囊/数据行 ↔ 假设/冻结方案 ↔ 源文献）。
    - `ContextView` + `context-model.ts`：升级 `estimateCjkWeightedTokens`（CJK 1.5x / ASCII 0.25x）、六大核心占比速览（`ContextBucketsSummary`）与原生 `<meter>` 课题累计花费护栏条（`BudgetGuardrailRow`，`$15` 提醒 / `$50` 暂停保护）。
    - `BiosafetyFallbackBanner`（`<BiosafetyFallbackBanner match onSwitchModel? />`、`detectBiosafetyFallback`、`MODEL_PICKER_FOCUS_EVENT`）：挂载于 `ConversationBlock` 轮末，识别 `drone-biosafety-refusal-v1` 或短模板疑似误拒答，一键切模重试。
  - **Props / Store / 动作函数**：
    - `StudyPlanGateCard` 读 `useSessionsStore(activeSessionId, cwd)`，调用 `window.pi.prompt`、`useDraftStore.updateDraft` + `COMPOSER_FOCUS_EVENT`、`useUiStore.openResourcePreview`、`pushToast`。
    - `ClaimEvidenceInspector` 读 `useTranscriptStore` 与 `window.pi.previewFile(".pi/drone/inquiry/provenance-graph.jsonl", cwd, true)`，脚本/CSV/方案走 `openResourcePreview`（`fragment: "L<row>"`、`confineToCwd: true`），文献走 `openLiteratureReader` / `openExternal`。
    - `BiosafetyFallbackBanner` 派发 `window.dispatchEvent(new Event("pi:focus-model-picker"))`，由 `RunConfigPicker` 监听聚焦展开底栏模型选择器并 `pushToast`。
  - **复用模板与 MWG**：`Fold`、`PreviewPaneHeader`、`pushToast`、`styles/drone-tokens.css` 语义 Token；卡片用 `<article>` + `container-type: inline-size` + `@container`，折叠用原生 `<details>`/`<summary>`，预算护栏用原生 `<meter>`，零浮动遮罩。

## 手机互联与移动端自举（T817ab）

- **共享同构客户端与契约（`@drone/shared`：`host-api/client.ts`、`host-api/mobile-link.ts`）**：
  - `createPiClient(ipc: IpcTransportLike, platform)` 统一生成桌面 preload 与移动端 WebSocket 的 `window.pi`；新增 `MobileLinkContract`（`getState / setPrefs / refreshOtp / revokeDevice` + `changed` 事件），挂在 `window.pi.mobileLink`。
- **移动端自举与配对门禁（`renderer/src/mobile-bridge/`、`main.tsx`、`v2/mobile/MobileDecisionCard.tsx`）**：
  - `MobileBootstrapHost` + `MobilePairingGate`：当 `!window.pi` 时渲染 Quiet Monochrome 配对门禁（`mobile-pairing.css`，`100dvh` 安全区）；支持 `?pair=DRN-xxx-xxx` 自动调用 `POST /mobile/pair` 并以 `history.replaceState` 立即抹除 URL 参数，或手动输入网关与 60s 一次性码。
  - `createMobileWsTransport`（`ws-ipc-transport.ts`）：首帧 `hello` 鉴权、`lastSeq` 断线补帧、`@capacitor/app` + `visibilitychange` 瞬时重连、`drone-html://` 自动改写为 `/mobile/html-preview/...`；凭据经 `device-credentials.ts`（`@capacitor/preferences` + `localStorage` 回退）持久化；`native-actions.ts` 封装 `@capacitor/haptics`（接入 `NeedsYouDecisionCard` 拍板触感）与 `@capacitor/share`。
- **桌面端「手机互联」实装（`v2/settings/MobileLinkTab.tsx`、`MobileLinkSections.tsx`、`mobile-link.css`）**：
  - 复用 `WorkbenchShell`、`GroupLabel / Rows / SettingRow / Segmented / StatusChip` 与 `Switch`；接入 `window.pi.mobileLink.{getState,setPrefs,refreshOtp,revokeDevice,onChanged}`。
  - `RealQrSvg` 基于 `uqr` 渲染真实可扫 SVG 二维码（编码 `pairUrl`）；`PairingStrip` 展示真实隧道/局域网/回环地址与一键复制；`PairedDevicesList` 展示已授权设备在线态、最近活跃时间与即时吊销（服务端 `4001` 踢下线）。

## 会话右栏去重合并、Bot 聚合交互抽屉与主对话联动预览（T825）

- **右栏工作目录去重合并（`v2/conversation/SyncPanel.tsx`、`PaneSections.tsx`）**：
  - 移除独立重复的 `v2-pane-artifacts` 折区，将 `ctx.deliveries` 与 `run.artifacts` 按路径去重合并进单一 `<Fold testId="v2-pane-folders">`（工作目录）；顶栏工具区显示文件计数徽标与「全部打开」访达定位动作，行内支持左键预览与右键 `buildFileMenu`（打开默认应用 / 在访达中显示 / 移到废纸篓）。
- **右栏 Bot 联动累计聚合与交互弹窗（`v2/conversation/chain-trajectory.ts`、`ChainTrajectorySection.tsx`、`BotChainInspectorModal.tsx`）**：
  - 纯函数 `groupChainNodesByBot(nodes) → BotChainGroup[]` 按 `node.to` 聚合历次联动（`analysis ×4`、`review ×2`），保留最新状态与按时间排列的每次运行记录。
  - `<BotChainInspectorModal groups initialBotId initialRunId? onClose />` 复用 `EditorialModal`（`size="lg"`）、`BotAvatar`、`HandoffCard` 与 `Markdown`，支持跨 Bot 切换与历次运行轮次切换，按需调 `getPi().peekSubagentMessages(sessionFile)` 展示子会话交互过程与完整交接回报。
- **主对话流子 Bot 悬停/点击结果摘要预览（`v2/conversation/process-model.ts`、`SubagentRunPreview.tsx`、`ProcessBlock.tsx`）**：
  - 纯函数 `summarizeSubagentOutput(output?, statusText?)` 与 `extractSubagentPreviewLines(output?, statusText?, maxLines?)` 从 `subagent` 工具输出提炼单行结论与 4–5 行核心要点，`RunModel.subagentOutputs` 按 `runId`/`key` 索引完整输出。
  - `<SubagentRunsStrip runs outputs? chain? />` 行内直显一句话结果摘要；Hover / Focus 180ms 浮出 `role="tooltip"` 轻量摘要卡（遵循 `modern-web-guidance` `hovercard` 指南与 `prefers-reduced-motion`）；Click 展开完整 Markdown 结果面板，并可一键打开 `BotChainInspectorModal` 查看完整交互。

## 设置、会话、文献、Bot、知识库、技能与手机互联细修（T827–T833）

- **Jev 决策模型可用模型胶囊组与模型设置区整合（T827 / T838，`v2/settings/{ProvidersTab,DecisionModelFields,DecisionModelSection,decision-model-form.ts,decision-model.css}`）**：
  - `DecisionModelSection`（支持 `embedded` 模式）已并入 `ProvidersTab` 顶部「默认模型分配」分组，右侧收敛为单一 `role="switch"` 开关 + 细线胶囊 `配置/收起` 按钮；展开后提供可用模型胶囊组、密钥保存与 3 项决策点开关；下方提供商分组改名为「添加模型提供商」并展示 `~/.pi/agent/models.json` 与 `~/.pi/agent/auth.json` 存储位置说明。
  - 复用模板：`Rows / SettingRow / StatusChip / StreamBar`、`pushToast`。
- **回合底栏维度切换与独立记忆模块（T828，`v2/conversation/{V2TurnFooter,ContextView,MemoryContextModule,context-view.css}`）**：
  - `V2TurnFooter` 支持点击切换底栏指标维度（Token / 耗时 / 费用等），`ContextView` 去除重复记忆块并由独立 `<MemoryContextModule />` 承接本会话持久记忆与上下文注入明细。
  - 复用模板：`Fold`、`styles/drone-tokens.css` 语义 Token。
- **文献书架首页与阅读器切换（T829，`v2/literature/{LiteratureBookshelf,LiteratureTopbar,LiteratureView,literature-storage.ts,literature.css}`）**：
  - `<LiteratureBookshelf />` 作为文献页默认书架首页，展示已收藏与最近阅读条目、导入入口及检索过滤；经 `LiteratureTopbar` 在书架视图与 PDF/正文阅读器之间无损切换，状态持久化至 `literature-storage.ts`。
  - 复用模板：`WorkbenchShell`、`StatusChip`、`pushToast`。
- **Bot 设置页非全屏自适应、统一文档壳体与运行标题（T830，`v2/bots/{BotSettingsView,BotSidePane,BotSideDocPane,BotRail,unified-memory-doc.ts,bots.css}`）**：
  - `BotSettingsView` 与 `BotRail` 适配非全屏窄视口（容器查询与弹性列宽）；`BotSidePane` / `BotSideDocPane` 统一 `SOUL.md` 与 `MEMORY.md` 文档壳体（`DocShell`）并在运行记录区展示任务标题与状态。
  - 复用模板：`WorkbenchShell`、`EditorialModal`、`askConfirm`、`pushToast`。
- **知识库绑定后整理向导弹窗与完整能力条（T831，`v2/knowledge/{VaultPostBindModal,KnowledgeCapabilitiesStrip,VaultBindModal,TidyPlanTab,use-kn-view.ts,knowledge-vault-ui.css}`）**：
  - 绑定 Vault 后立即弹出 `<VaultPostBindModal />` 引导整理与初始化，并配合 `<KnowledgeCapabilitiesStrip />` 在知识库首页展示完整索引/图谱/Wiki/整理能力状态与快捷入口。
  - 复用模板：`EditorialModal`、`StatusChip`、`pushToast`。
- **技能预览面板中文简介与弹性滚动（T832，`v2/skills/{SkillPreviewPane,skill-zh-summary.ts,skills.css}`）**：
  - `SkillPreviewPane` 集成 `skill-zh-summary.ts` 在头部呈现精选中文简介，并修复 `SKILL.md` 长正文容器的纵向弹性滚动（`min-height: 0` + 独立滚动区）。
  - 复用模板：`WorkbenchShell`、`BriefEditor`、`pushToast`。
- **移动端 6 位纯数字配对码与记住设备重连（T833，`mobile-bridge/{MobilePairingGate,MobileBootstrapHost,device-credentials.ts,ws-ipc-transport.ts}`、`v2/settings/{MobileLinkTab,MobileLinkSections}`）**：
  - `MobilePairingGate` 改为 6 位纯数字配对 OTP 输入（匹配桌面端 `MobileLinkSections` 展示）并支持「记住此设备」凭据持久化，断线或重开后经 `device-credentials.ts` + `ws-ipc-transport.ts` 自动重连。
  - 复用模板：`EditorialModal` 风格卡片、`StatusChip`、`pushToast`。

## 全站 26 项细修与体验升级（T839a–T839e）

- **设置、壳体、输入框与扫码配对收口（T839a，`v2/settings/*`、`v2/blocks/ConversationBlock.tsx`、`v2/{sidebar,composer}.css`、`mobile-bridge/MobilePairingGate.tsx`）**：
  - `ProvidersTab` 暴露可点击 `~/.pi/agent/models.json` 与 `auth.json` 按钮（经 `openResourceExternal` 自动创建 `{}` 或打开目录）；`DecisionModelSection` 补齐底线；`.v2-prov-auth-badge` 解除 180px 截断；`SettingsSheet` 左栏收窄为 136px（`drone.v2.rail.settings.v2`）；`ConversationBlock` 补齐 40px `sideHeader`；`WorkbenchNav` 导航/会话组加半透明语义蒙版；`composer.css` 外层 `:focus-within` 替代内部聚焦框；`MobileLinkSections` / `MobilePairingGate` 移除 6 位配对码仅保留扫码与记住设备重连。
- **文献阅读与书架升级（T839b，`v2/literature/{LiteratureTopbar,LiteratureBookshelf,LiteratureCoverThumb,LiteratureParallelView,LiteratureMarkPopover,LiteratureToolPopovers,LiteratureAnnotationsOverlay}`）**：
  - 书架新增 5 类科研文献分类栏与真实 PDF 首页封面缩略图；阅读器顶栏统一为标记/译/全/Paper2Agent 图标条，开启「全」进入 1:1 左右对照悬停联动并自动展开目录，零底部划词面板。复用 `WorkbenchShell`、`StatusChip`、`pushToast`。
- **Bot 能力分组、双层记忆与技能来源同级化（T839c，`v2/bots/{CapabilitySection,bot-tool-catalog.ts,BotSideMemorySection}`、`v2/skills/{SkillsView,SkillsParts,builtin-skill-repos.tsx}`）**：
  - Bot 能力全部归入语义分组；右栏记忆拆分为「全局记忆 / 项目记忆 `MEMORY.md`」；技能页移除顶部横幅，内置源与社区源同级列出并附可点击目录说明。复用 `DocShell`、`StatusChip`。
- **知识库深度整理、记忆归并、Wiki 短名与日程周视图（T839d，`v2/knowledge/{wiki-node-names.ts,VaultDeepContentTidyModal,MemoryConsolidateModal,MemoryLayerBar}`、`v2/schedule/{ScheduleCalendarView,ScheduleWeekTimeline,ScheduleCreateModal,manual-plans.ts}`）**：
  - Wiki 节点自动中文/清洗短名；知识库能力条新增「深度内容整理」与记忆「主题分组 / 整理记忆」归并弹窗；日程页支持「月 / 周」切换与点击格子起止时间新建手动计划或 Bot 任务。复用 `EditorialModal`、`WorkbenchShell`。
- **主会话进程流 Jev 第一行与记忆/知识库召回同轨（T839e，`v2/conversation/{ProcessBlock,process-context-steps.ts,JevRouteNote,StepKindChip}`、`shared/src/context-recall.ts`）**：
  - `ProcessBlock` 将 `Jev` 置顶第 1 行，紧随首轮自动召回与 Agent 主动召集的 `记忆` / `知识库` 步骤，与思考/工具调用同轨呈现。

## 文献 Top Layer 弹层、1:1 原版对照阅读、技能双层仓库目录与 ACP 权限桥接（T840a–T840c）

- **文献顶栏原生 `popover="auto"` + CSS Anchor 弹层与 1:1 真实 PDF 对照（T840a，`v2/literature/{LiteratureToolPopovers,LiteratureMarkPopover,LiteratureParallelView,LiteratureCanvas,pdf-layout-blocks.ts,pdf-figure-crops.ts,use-lit-pdf-reader.ts,literature-upgrade.css}`）**：
  - `LiteratureToolPopovers` / `LiteratureMarkPopover` 改用 Chromium 原生 Top Layer `popover="auto"` + `anchor-name` / `position-anchor` / `position-try-fallbacks: flip-block, flip-inline`，脱离顶栏 `overflow` 裁切，零越界。
  - `LiteratureParallelView`（`pdfCanvasRef / pdfPageSize / pdfRendering / blocks`）左侧直接渲染真实 PDF `<canvas>` 与版面坐标热区，右侧由 `pdf-layout-blocks.ts` 保留文章大标题 / 章节标题 / 正文层级，并由 `pdf-figure-crops.ts` 裁切原图嵌入译文流，双侧悬停与滚动 1:1 联动。复用 `WorkbenchShell`、`v2-cap-btn`。
- **技能两级来源仓库目录模板（T840b，`v2/skills/{SkillRepoGroupList,SkillRepoActions,skill-repo-groups.ts,SkillsParts,skills.css}`）**：
  - `SkillRepoGroupList` + `skill-repo-groups.ts` 将已安装技能按上游来源仓库归组为「顶部仓库分类跳转目录条 → 一级仓库标题（含 `Gyoungwe/Drone` 与第三方仓库）→ 二级缩进技能列表」，`RepoGroupActions`（`SkillRepoActions.tsx`）统一全部仓库标题右侧「检查更新 / 更新」排版。复用 `CapabilityRow`、`SkillPreviewPane`、`v2-cap-btn`。
- **Antigravity ACP 权限桥接与过程块文案（T840c，`backend/src/session-engine/antigravity-acp-permission.ts`、`v2/conversation/{process-model.ts,step-text.ts}`）**：
  - `ProcessBlock` 识别 `antigravity_acp_permission`，展示「等待 / 已完成 / 失败 Antigravity 操作授权」而非原始 UUID；后端通过 `INTERNAL_PROVIDER_BRIDGE_TOOLS` 与 `protectInternalProviderBridgeTools` 防止 Bot 切换裁剪并联动会话权限模式（`default` 经 `AskGate` 弹窗选择、`fullAccess` 自动放行）。

## 知识库统一 10 分类与模式 B 异构库纯知识迁移向导（T863 / #216）

- **统一 10 大知识分类映射与侧边栏筛选（`v2/knowledge/{knowledge-categories.ts,WikiCategorySidebar.tsx,types.ts,kn-mutations.ts,vault-data.ts}`）**：
  - `KNOWLEDGE_CATEGORIES` 对齐 `pi-knowledge` `drone-note/1` 唯一真源（`wiki / paper / method / software / dataset / idea / project / run / journal / inbox`，兜底 `other` 仅在计数 >0 时显示），`classifyWikiNode()` 统一映射 `concept / entity / protocol / script / dataset / run` 等类型与路径语义。
  - 复用模板：`UnderlineTabs`、`FilterPillGroup`、`CountBadge`、`MetaTag`、`StatusChip`、`V2Button`。
- **模式 B 异构库纯知识迁移向导与预览表（`v2/knowledge/{ModeBMigrationTab.tsx,ModeBPreviewTable.tsx,knowledge-mode-b.css,VaultPostBindModal.tsx,VaultTidyReviewModal.tsx,VaultHistoryTab.tsx}`）**：
  - `VaultPostBindModal` 新增 `"mode-b"` 策略卡（`onEnterModeB`）；`VaultTidyReviewModal` 升级为 `UnderlineTabs` 并新增「模式 B 迁移」页签（支持未绑定状态直达），经 `window.pi.knowledgeAct` 转发 `modeBPlan` / `modeBApply` / `modeBUndo`（桌面主帧 `assertMainFrame` 守卫）。
  - `ModeBMigrationTab` + `ModeBPreviewTable` 提供只读源库/目标库/子目录试跑表单、Dry-run 总览统计、可编辑中文课题 Slug 响应式表（sticky `thead` + `@container` 窄屏堆叠）、`.canvas` / `dataview` DQL / `dataviewjs` 折叠复核清单、显式勾选确认执行、一键绑定新 Vault 与批次撤销（同步衔接 `VaultHistoryTab`）。
  - 复用模板：`EditorialModal`、`UnderlineTabs`、`InlineBanner`、`Fold`、`V2Button`、`StatusChip`、`MetaTag`、`CountBadge`、`StreamBar`、`pushToast`。

## 本地 Laya ONNX 决策引擎切换与一键安装（T884-L3 / #289）

- **引擎切换与本地模型安装配置区（`v2/settings/{DecisionModelSection.tsx,LocalLayaFields.tsx,local-laya.css}`）**：
  - `DecisionModelSection` 展开面板顶部新增 `DecisionEngineSwitchRow`（复用 `<Segmented>`），支持 `"laya-local"`（本地引擎）与 `"typesafe-cloud"`（云端引擎）即时切换（调 `getPi().saveDecisionModelSettings({ enabled, engine })`），并挂载 `getPi().onLocalLayaProgress?.(...)` 实时订阅与卸载清理；下方 6 个决策点开关与 `DecisionCorpusCard` 100% 复用不变；`<UsagePointsRow engine? />` 按引擎切换底部隐私边界文案（`privacyNote` 云端 / `privacyNoteLocal` 本地回环零出境）。
  - `<LocalLayaFields status resolvedModel? busy testing testResult setSettings runBusy onTest t />` 完整承接未安装 / 平台不支持 / 安装中（原生 `<progress>` + `aria-live="polite"` 阶段与 MB 进度 + 取消）/ 已安装（来源与磁盘 `<MetaTag>` + 本地热身检测 / 导入本地目录 / `askConfirm({ danger: true })` 卸载）/ 错误 5 态；说明 `<InlineBanner>` 仅在未安装、平台不支持或报错时渲染。
  - 对接桌面独占契约：`installLocalLayaModel`、`cancelLocalLayaInstall`、`importLocalLayaModel`、`uninstallLocalLayaModel`、`testDecisionModelConnection` 与 `onLocalLayaProgress`。
  - 复用模板：`SettingRow`、`Segmented`、`StatusChip`、`V2Button`（`size="sm"`，8px 圆角）、`MetaTag`、`InlineBanner`、`ConnectionBanner`、`askConfirm`、`pushToast`。
- **移动端决策引擎只读状态卡（`v2/mobile/MobileDecisionCard.tsx`）**：
  - 在保留 `NeedsYouDecisionCard` 不变的基础上新增 `<MobileDecisionEngineCard settings />`，于移动端设置视图展示当前启用的决策引擎（「本地 Laya ONNX（离线）」或「TypeSafe 云端」）、无框 `StatusChip` 就绪状态与活跃决策点计数；不暴露桌面独占的安装/卸载/本地导入/写操作按钮，折叠展开按钮使用 `<V2Button size="touch">`（`>= 44px` 触控热区）。
  - 复用模板：`StatusChip`、`MetaTag`、`InlineBanner`、`V2Button`。

## 6 科研决策点 V2 前端触发反馈与运行态刷新（T886-B）

- **对话过程块本地 Laya 路由与召回门控/精排（`v2/conversation/{ProcessBlock.tsx,StepKindChip.tsx,RecallStepDetail.tsx,recall-step-detail.css,process-context-steps.ts,step-text.ts}`）**：
  - `StepKindChip` 新增可选 `label?: string`，当 `route.engine === "laya-local"` 时将路由芯片标为 `Laya`，`hosted-jev` 或缺省保持 `Jev`。
  - `ContextStepMeta` 的 `knowledgeRecall` 分支扩展 `engine` / `recallGate` / `recallRerank`；存在门控或精排时，`stepTitle` 渲染紧凑摘要（如 `Laya · 召回门控 · 知识库 93% · 精排保留 1/3 篇` 及柔和回退说明），展开态由 `<RecallStepDetail meta t />` 展示三开关判定与置信度，并用 `MetaTag` 呈现精排保留的文档标题芯片。
- **日程运行记录筛查元数据（`v2/schedule/{schedule-model.ts,ScheduleHistory.tsx,schedule.css}`）**：
  - `HistoryRow` 新增可选 `screening?: RoutineScreeningInfo`（由 `historyRows` 优先取结束事件、其次同 `taskId` 的 `started` 事件）；`HistoryItem` 内渲染 `<ScreeningLine>`，复用无框 `StatusChip` 区分 `Laya/Jev 筛查放行`、`筛查跳过` 与 `筛查回退（<reason>）· 照常运行`。
- **技能页领域归类标签与来源（`v2/skills/{capability-items.ts,CapabilityRow.tsx,SkillPreviewPane.tsx}`）**：
  - `CapItem` 透传 `LoadedSkill` 的 `domain` / `domainLabel` / `domainSource`；列表行用 `MetaTag` 呈现科研领域，行内展开抽屉与右侧 `SkillPreviewPane` 展示归类来源（`Laya 自动归类` / `Jev 自动归类` / `前置标注` / `规则匹配`），无数据时不渲染空壳。
- **记忆沉淀提案预览与真实正文落盘（`v2/knowledge/{MemoryProposalBanner.tsx,knowledge.css}`）**：
  - `ProposalItem` 展示 `suggestedTitle` 与 2 行 `line-clamp` 截断的 `suggestedContent` 预览；`persistAcceptedProposal` 优先写入真实标题与正文，仅在缺省时回退默认模板。
- **设置页本地 Laya 热身运行态即时刷新（`v2/settings/{DecisionModelSection.tsx,LocalLayaFields.tsx}`、`i18n/sections/settings-provider-models.{zh,en}.ts`）**：
  - `localStatusRunning` 文案升级为「已安装 · 运行中（空闲 5 分钟自动释放）」/ `Installed · Running (auto-exits after 5 min idle)`；`DecisionModelSection` 在本地 Laya 热身测试成功后立即拉取最新 `localLaya` 状态，并与 `onLocalLayaProgress` 实时推送协同刷新。

## 长科研会话性能三件套（T897 Wave B2 / #331）

- **40 行挂载窗口与单一共享 `ResizeObserver`（`components/chat/{message-window.ts,use-message-window.ts,shared-resize-observer.ts,MessageList.tsx,ToolCallCard.tsx,StreamingMarquee.tsx}`）**：
  - `MessageList` 经 `useMessageWindow` 默认仅挂载最近 `INITIAL_MOUNT_ROWS = 40` 行；向上滚近顶部（`< 240px`）或点击顶部 `<V2Button variant="ghost" size="xs" data-testid="load-older-messages">` 按 `+40` 行增量补载，并通过 `scrollHeight` 增量补偿精确保持滚动锚点不跳动；切换会话自动重置窗口。
  - 非首屏历史行施加 `.chat-row-deferred`（`content-visibility: auto` + `contain-intrinsic-size: auto none auto 120px`），末尾首屏行（`DEFERRED_TAIL_SKIP_ROWS = 6`）不施加以避免延迟首帧。
  - `observeResize(element, callback)` 提供模块级唯一惰性 `ResizeObserver`（同帧 `requestAnimationFrame` 合并派发、无监听者自动断开），统一承载 `MessageList`、`ToolCallCard`、`StreamingMarquee` 尺寸测量。
- **对话区右侧轻量会话 Minimap（`components/chat/{SessionMinimap.tsx,session-minimap.css}`）**：
  - `<SessionMinimap turns activeTurnIndex onSelectTurn />`：仅当用户提问轮次 `>= 3` 时显示，每轮一条极简细线刻度（遵循 Quiet Monochrome v2 语义 Token）；悬停或聚焦显示轮次序号与纯文本首行摘要，支持点击/拖拽定位（若目标轮次在 40 行窗口外，先调用 `expandWindowToIncludeRow` 拉起历史再对齐定位）与 `Alt+ArrowUp` / `Alt+ArrowDown` 键盘切轮（输入框聚焦时不拦截）；窄桌面窗（`< 960px` / `@container chat-stream (max-width: 820px)`）与移动端自动隐藏。
- **展示型大图外置媒体侧车与按需解码（`backend/src/session/session-media.ts`、`desktop/src/main/session-media-protocol.ts`、`components/chat/{DeferredMediaImage.tsx,ImagePreview.tsx,MessageItem.tsx}`）**：
  - `externalizeDisplayImage` 仅将 `>= 64 KiB` 的展示型工具输出大图按内容 SHA-256 原子落盘到 `<agentDir>/drone/session-media/<sha256>.<ext>`（目录 `0o700`、文件 `0o600`，绝不写入 `~/.pi/agent/sessions/`，用户附件与模型视觉输入保持原语义不变），并在 `ImageInput` 附带 `mediaId` 与解析出的 `width`/`height`。
  - 主进程注册只读 `drone-media://media/<sha256>.<ext>` 协议（严格 SHA-256 文件名白名单 + `lstat`/`realpath` 拒绝 symlink 与路径穿越 + `immutable` 强缓存）；前端 `<DeferredMediaImage image alt className? />` 经共享单实例 `IntersectionObserver`（`rootMargin: 300px`）进视口异步解码、离屏保持等宽高比占位（CLS = 0），点击经 `imageSrc` 打开既有 `ImagePreviewOverlay`。
  - 复用模板：`V2Button`、`ImagePreviewOverlay`（`EditorialSheet` Top Layer）、语义 Token。

## 待发送消息「3 条卡片堆 + 运行中 steer 提前引导」（T897 Wave B1 / #331）

- **3 条待发送卡片堆（`v2/blocks/PendingQueueStack.tsx` + `pending-queue.css`）**：
  - 挂载于 `ResearchComposer.tsx` 输入框正上方（`ComposerNotices` 传 `hideQueueBar` 避免与旧 `QueueBar` 重复渲染），数据源为 `transcript.pendingMessages`（严格由后端 `queue_update` 广播与打开会话时的 `getPendingQueue` 驱动，客户端不本地抢写队列顺序或状态）。
  - Props：`{ items: readonly PendingQueueItem[]; disabled?: boolean; onAction: (itemId: string, action: QueueActionKind) => void }`；逐条动作经 `useComposerSend.handleQueueAction` 调用 `getPi().queueAction({ sessionId, itemId, action })`（`takeBack` / `delete` / `steer` / `unsteer`）；停止（`handleStop`）经 `clearQueue` 整组取回 `steering + followUp` 并合并回填草稿，不丢已输入文本。
  - 交互与无障碍：单条隐藏折叠箭头但保留 24px 对齐槽位防按钮跳动；多条折叠态下层仅露底边轮廓且 `aria-hidden="true"`、不画正文防透字、无聚焦子项；展开态逐条提供 `提前引导` / `撤回排队` / `取回编辑` / `删除`。
  - 复用模板：`V2Button`（`size="sm"` / `size="xs" iconOnly`，8px 圆角）、`StatusChip`（`tone="working"` 无框「引导中」）、`MetaTag`（6px 附件计数占位）。
- **高光「引导中」气泡（`v2/blocks/SteeringBubble.tsx`）**：
  - 挂载于 `ConversationBlock.tsx` 的 `.v2-convo-foot` 顶部（消息流与 `ResearchComposer` 之间，不修改 `MessageList.tsx`），展示当前尚未进入模型上下文的 `kind === "steer"` 条目，进入上下文并由后端 `queue_update` 消去后原位消退转正。
  - 复用模板：`StatusChip`（`tone="working"`）、`MetaTag`。

## 科研工作台效率件包（T897 Wave C2 / #331）

- **第三方 npm Pi 扩展原地检查与更新（`v2/skills/{NpmUpdateButtons.tsx,CapabilityRow.tsx,capability-items.ts}`）**：
  - `<NpmUpdateButtons item env />` 仅针对 `item.npmUpdate`（排除 `@gyoungwe/*` 锁版首方扩展与本地/git 源）渲染「检查更新」与「更新至 vX.Y.Z」`V2Button size="sm"`，并附更新中 `StreamBar` 状态反馈；对接 `PackagesContract.{checkThirdPartyNpmUpdates,updateThirdPartyNpmPackage}`（主帧守卫 + 移动端桌面独占拦截）。
  - 复用模板：`V2Button`、`StreamBar`、`pushToast`。
- **全局 `Cmd+K` 会话搜索与安全归档（`v2/blocks/{SessionSearchModal.tsx,session-search-modal.css}`、`v2/session-menu.ts`、`v2/AppV2.tsx`）**：
  - `<SessionSearchModal open onClose />` 基于 `<EditorialModal>`（原生 `<dialog closedby>` Top Layer），由 `AppV2` 监听全局 `Cmd+K` / `Ctrl+K` 唤醒；支持关键词检索标题/项目/摘要、`↑/↓` 与 `Enter` 键盘直达、`Segmented` 切换「全部 / 活跃 / 已归档」、`<MetaTag>` 归档标记与 `V2Button size="sm"` 一键恢复。
  - `buildSidebarSessionMenu` 新增「归档会话」入口（`archiveSidebarSession` / `unarchiveSidebarSession`），对接 `SessionsContract.{archiveSession,unarchiveSession,listArchivedSessionIds}`（Fail-Closed 拒绝运行中/排队中/待确认会话，归档元数据仅存 `<agentDir>/drone/archived-sessions.json`）。
  - 复用模板：`EditorialModal`、`Segmented`、`MetaTag`、`V2Button`、`pushToast`。
- **外观独立四档字号预设 & Provider「默认隐藏全部模型」持久策略（`v2/settings/{AppearanceTab.tsx,v2-prefs.ts,ProviderModelPicker.tsx}`、`styles/drone-tokens.css`）**：
  - `AppearanceTab` 新增「界面字号」（13–16px）与「代码字号」（12–15px）两组四档 `Segmented`（小 / 标准 / 大 / 特大），经 `useV2Prefs` 持久化至 `saveUiState` 并由 `useApplyV2Prefs` 写入 `--v2-ui-font-size` / `--v2-code-font-size`。
  - `ProviderModelPicker` 接入 `isModelHidden` 与 `useSettingsStore.setProviderHidden`：无筛选条件点击「全不选 / 全选」进入或退出 Provider 级默认隐藏模式（新同步模型自动隐藏，单模型开关操作 `shownModels` 白名单），并在默认隐藏态展示无框 `StatusChip` 提示。
  - 复用模板：`SettingRow`、`Segmented`、`StatusChip`、`pushToast`。

## 实机体验打磨六合一（T903 / #346）

- **回合底栏统一收口（`v2/conversation/V2TurnFooter.tsx`、`components/chat/{turn-meta.ts,message-row-renderer.tsx,MessageList.tsx,MessageItem.tsx}`、`v2/blocks/ConversationBlock.tsx`）**：
  - `V2TurnFooter` 新增 `forkEntryId?` / `forkMatchText?`（由 `deriveTurnDisplayMeta` 派生），左侧 `role="toolbar"` 统一呈现 `CopyButton` + `ForkButton` + `PanelRightIcon`（共享 `Tooltip side="top"`）；`ConversationBlock` 传 `showForkAction={false}` 与 `showCopyAction={false}`，正文下方不再浮出孤立 `ForkButton`，同时去掉 `.v2-process` 上下双横线，回合末尾仅留 1 条底栏上方细线。
- **右栏默认收窄与记忆提案窄栏适配（`v2/shell/{use-shell-layout.ts,workbench-shell.css}`、`v2/knowledge/{MemoryProposalBanner.tsx,memory-proposal-banner.css}`、`v2/conversation/MemoryContextModule.tsx`）**：
  - `DEFAULT_RIGHT_SIDE_WIDTH` 由 `340px` 调整为 `240px`；`MemoryProposalBanner` 拆出独立 `memory-proposal-banner.css`（`.v2-mem-proposal-*` 前缀，彻底隔离 `BotProposalCard`），支持 `compact?` 与 `@container (max-width: 340px)` 窄栏折行布局，复用 `InlineBanner`、`V2Button`（`size="xs" | "sm"`）、`MetaTag`。
- **技能与扩展页全链路热更新（`v2/skills/{capability-urls.ts,skill-repo-groups.ts,builtin-skill-repos.tsx,use-skills-data.ts}`）**：
  - `/skills/research-packs/<packId>/` 技能自动反查 `RESEARCH_SKILL_SOURCES` 归入对应内置源分组；`useBuiltinSkillRepoItems` 按每包 `id:installedCommit:skillCount` 签名变化即时刷新；`useSkillsData` 等待全部 store 刷新落齐并监听 `focus`/`visibilitychange`（2s 节流）实现外部 CLI 写入自动刷新。

## 桌面底部状态栏与订阅额度（T906 / Item #349）

- **全宽 24px 桌面底部状态栏与 5h / 7d 订阅额度（`v2/shell/{WorkbenchStatusBar.tsx,workbench-status-bar.css,use-subscription-quota.ts,quota-format.ts}`、`v2/AppV2.tsx`）**：
  - **共享契约**：`@drone/shared` 新增独立 `QuotaContract`（`packages/shared/src/host-api/quota.ts`，`quota:getSubscriptionQuota`），经 `createPiClient` 自动暴露为 `window.pi.getSubscriptionQuota({ force? })`，并登记进 `mobile-gateway/policy.ts` 的 `DESKTOP_ONLY_CHANNELS`（桌面独占）。
  - **积木与 Props / Hook**：
    - `<WorkbenchStatusBar initialDelayMs? pollIntervalMs? />` 挂载于 `AppV2.tsx` 桌面端 `!isMobile` 分支的 `.v2-frame` 下方（移动端不渲染），高 `24px`、顶部 `1px solid var(--color-border)` 细线；左侧克制展示当前工作目录名与当前会话模型名，右侧展示各有效订阅 Provider 的紧凑摘要（6px 语义圆点 + `5h / 7d` 已用 % + 重置倒计时）。
    - `useSubscriptionQuota({ enabled?, initialDelayMs?, pollIntervalMs? })`：启动延迟 2s 首拉，采用防重叠 `setTimeout` 链每 10 分钟静默刷新（仅 `document.visibilityState === "visible"` 时触发），暴露 `{ snapshot, loading, refresh }`。
    - `quota-format.ts` 纯函数：`formatResetCountdown(resetAtIso, nowMs, lang)`（同日时刻 / 跨日星期 / 即将刷新）、`quotaTone(usedPercent)`（`<50` `idle` / `50–79` `warn` / `>=80` `err`）、`selectSummaryBuckets(provider, currentModelId?)`。
  - **复用模板与 MWG**：`PopoverCard`（原生 `popover="auto"` + CSS Anchor Positioning `placement="top-end"`）、`V2Button`（`size="xs" variant="ghost"` 手动刷新）、原生 `<progress>`（`appearance: none`、`border: 0 solid`、`overflow: clip`、3px 细线进度条）。

## 模型选择严格白名单（T918 / Item #379）

- `ProviderModelPicker` 的勾选集合是模型可选性的唯一来源：取消单个模型或筛选后批量调整时，经 `setModelsHidden(provider, checkedIds, false)` 保存当前完整勾选集合并切入 `hiddenProviders` + `shownModels`；无筛选「全不选」走 `setProviderHidden(true)` 并清空该提供商的 `shownModels`；无筛选「全选」同样写入当前全部模型的完整白名单（不退出 `hiddenProviders`），之后上游新同步的模型仍默认不勾选。
- `SessionModelsService.listModels()` 只返回已配置凭证且通过 `isModelHidden` 的模型，`useSessionsStore.loadModels()` 让设置上方、Bot 与会话下拉同步刷新；未勾选的已保存值显示为禁用占位并从选项中排除，空闲草稿模型失效时回落到首个可用模型，真实会话不触发切换。
- 复用模板：`ProviderModelPicker`（模型勾选与同步）、设置页及 Bot 的 `Select`（禁用值占位）、`StatusChip`（Provider 默认隐藏状态）；焦点态画在完整模型胶囊外沿。
- **底边栏专属「主机连接状态卡片」（T911 / Item #355，`v2/shell/{StatusBarHostCard.tsx,use-statusbar-hosts.ts,WorkbenchStatusBar.tsx,workbench-status-bar.css}`）**：
  - **积木与 Hook**：
    - `useStatusBarHosts({ enabled?, cwd?, initialDelayMs? })`：零新增 IPC，复用 `window.pi.{listHosts,probeHost,listProviders,testProvider}` 与 `useProjectMeta(cwd)`；桌面端延迟 `2.5s` 静默首拉（仅读列表，不主动发起探测）并监听 `window` `focus` 轻量同步，暴露 `{ computeHosts, modelHosts, defaultHostId, probingHostIds, testingProviderIds, probingAll, refreshList, probeComputeHost, testModelHost, probeAll }`。
    - `<StatusBarHostCard initialDelayMs? state? />`：挂载于 `WorkbenchStatusBar` 右侧 `.v2-sb-right`（紧邻订阅额度左侧，均存在时以 `.v2-sb-sep` 分隔）；无远程算力主机且无私有/自定义模型服务时静默隐藏；点击弹出 `PopoverCard`（`placement="top-end"`），分组展示「算力主机」（默认标记、`endpointLine`、`resourceLine`、`StatusChip`、单台重测）与「主机 / 自定义模型服务」（脱敏 `host:port`、模型数、`StatusChip`、精准本地化诊断与单台测连），底栏支持直达「管理主机」（`useUiStore.setView("hosts")`）、「模型设置」（`useSettingsStore.openWith("models")`）与「全部重测」。
  - **复用模板与 MWG**：`PopoverCard`、`V2Button`（`size="xs" variant="ghost"`，8px 圆角）、`StatusChip`（无框语义圆点）、`MetaTag`（6px 等宽）。

## 技能与连接 × Bot 自动联动（T913 / #359）

- **主 Bot 全亮、按领域自动匹配与免复制轻量覆盖（`shared/host-api/{bot-skill-auto-map.ts,bots.ts,bots-schemas.ts}`、`backend/bots/{capability-overrides.ts,host-runtime.ts}`、`v2/skills/{assignment.ts,skill-actions.ts,CapabilityRowActions.tsx,SkillsParts.tsx}`）**：
  - 共享纯函数 `matchAutoSpecialistBots` / `computeAutoMatchedSkillsByBot` 按 15 领域 ID + 仓库名 + 关键词将已装技能自动归属到 `analysis` / `literature` / `knowledge` / `review`；`BotHostRuntime.readRoster` 保留 `verifyBundledBotDigest` 原样校验，并合并内置基础 + 自动匹配 + `~/.pi/agent/drone/bot-capability-overrides.json` 轻量覆盖；子会话 `resolveChildEffectiveCapabilities`（`backend/tools/subagent/child-mcp.ts`）与 `DefaultResourceLoader.skillsOverride` 同步生效。
  - 新增 `BotsContract.{updateCapabilities,resetCapabilities}`（主帧守卫 + 移动端桌面独占拦截）；单技能与整仓开关优先走 `window.pi.updateBotCapabilities`（内置 Bot 免复制 `.md`，支持单次批量更新）；工具栏 `Toolbar` 在任一内置 Bot 存在覆盖时展示 `V2Button size="sm" variant="ghost"`「恢复默认分配」（`data-testid="v2-skills-reset-defaults"`）。
  - `CapabilityRowActions` 悬停 tooltip 经 `litSource` 区分「默认全量（主 Bot）」/「按领域自动匹配」/「已手动调整」。
- **仓库分组头整仓一键开关（`v2/skills/{RepoBotAssign.tsx,skill-bot-assign.css,SkillRepoGroupList.tsx}`）**：
  - `<RepoBotAssign group env />` 挂在 `SkillRepoGroupList` 分组头 `.v2-repo-actions` 内，提供紧凑 Bot 头像覆盖条（全亮 / 半亮部分 / 未分配，点击单次批量 IPC 切换整仓）+ 原生 `PopoverCard` 明细与「全部 Bot 开启/关闭整仓」按钮。
  - 复用模板：`V2Button`（8px 圆角）、`PopoverCard`（CSS Anchor Positioning + `:popover-open` 隔离）、`StatusChip`、`BotAvatar`、`pushToast`；独立样式表 `skill-bot-assign.css`（不动冻结的 `skills.css`）。

## 会话右栏真实工作目录文件树（T908 / #352）

- **只读工作目录契约与主进程 IPC（`shared/src/host-api/workspace-files.ts`、`desktop/src/main/ipc/workspace-files.ts`、`mobile-gateway/policy.ts`）**：
  - 新增 `WorkspaceFilesContract`（`listWorkspaceDir({ cwd, subPath?, showHidden? }) → WorkspaceDirListing`），通过 `realpath` + `isInsideRoot` 拦截 `..` 路径穿越、绝对 `subPath` 与逃逸工作区的符号链接；仅列单层目录（上限 200 项，设 `truncated` / `totalCount`），默认过滤 `node_modules` / `.git` / `__pycache__` / `.venv` / 隐藏项，不使用 `fs.watch({ recursive: true })`；已登记至 `READONLY_ALLOWED_CHANNELS` 并启用 `assertMainFrame`。
- **懒加载文件树与写盘静默刷新（`v2/conversation/{use-workspace-tree.ts,WorkspaceFileTree.tsx,workspace-file-tree.css,SyncPanel.tsx}`）**：
  - `useWorkspaceTree(cwd, refreshSignal?)` 按需懒加载根目录与展开子目录，切 `cwd` 自动重置并用 generation 防竞态；监听会话运行态/步骤/交付变化与窗口 `focus` 做 300ms 防抖静默刷新且保留已展开目录。
  - `<WorkspaceFileTree cwd deliveredFiles tree />` 展示真实磁盘文件树，对本会话交付文件叠加 `<MetaTag tone="accent">`「已交付」微标（未展开子目录内的交付文件在顶部紧凑置顶、展开后自动去重）；点击文件打开 `openResourcePreview`，右键复用 `buildFileMenu`；`SyncPanel` 顶栏工具区增加手动刷新 `<V2Button variant="ghost" size="xs" iconOnly />`。
  - 复用模板：`Fold`、`MetaTag`、`CountBadge`、`V2Button`、`buildFileMenu`、`styles/drone-tokens.css` 语义 Token。

## 知识库动态分类与管理弹窗（T910b / #354）

- **动态分类筛选条与分组目录（`v2/knowledge/{types.ts,knowledge-categories.ts,vault-data.ts,use-vault-data.ts,use-kn-view.ts,WikiCategorySidebar.tsx,WikiLayer.tsx}`）**：
  - `WikiCategory` 放宽为 `string`（保留 `BuiltinWikiCategory`）；`useVaultData` 并行拉取 `query: "categories"` 并向 `KnView` 暴露 `categoriesState` 与 `bindingRevision`；`vault-data.ts` 优先采用 `pi-knowledge@1.3.0` 返回的 `graph.nodes[].category`，缺省时回退 `classifyWikiNode`。
  - `buildWikiFilterOrder` 按 `all → 10 类内置种子 → 已固化自定义类（按计数降序）→ 自动发现类（前 12 个，附轻量发现标记）→ other（>0 显示）` 排序，`resolveCategoryDisplayLabel` 优先展示注册表自定义 `label`；`WikiFilterBar` 尾部挂 `V2Button`（`size="xs" variant="ghost"`，8px 圆角）「管理分类」入口。
  - 复用模板：`FilterPillGroup`、`CountBadge`、`MetaTag`、`StatusChip`、`V2Button`。
- **知识库分类管理弹窗（`v2/knowledge/{VaultCategoriesModal.tsx,VaultCategoryRow.tsx,knowledge-categories-modal.css,KnowledgeMemoryView.tsx}`）**：
  - Props：`{ categoriesState: VaultCategoriesResultView | null; bindingRevision: number | null; cwd: string | null; onClose: () => void; onMutated: (info?: { removedCategoryId?: string }) => void }`；对接 `window.pi.knowledgeAct` 转发 `categoryCreate / categoryRename / categoryMerge / categoryDelete / categoryPromote`（所有归一、碰撞检测、合并与落盘由 `@gyoungwe/pi-knowledge@1.3.0` 独占）。
  - 支持新建分类（名称 + 可选别名）、自动发现类「固化为分类 / 合并到…」、自定义类「重命名 / 合并到…（默认仅前向别名路由，`rewriteNotes` 复选框默认不勾选）/ 删除」、10 类核心内置分类只编辑显示名/别名不可删除；`@container (max-width: 520px)` 移动端自动折行堆叠且按钮满足 `min-block-size: 44px`。
  - 复用模板：`EditorialModal`（`size="md"` Top Layer）、`InlineBanner`、`V2Button`、`MetaTag`、`CountBadge`、`Select`。
- **深度内容整理 SOP 分类体系注入（`v2/knowledge/{deep-tidy-helpers.ts,VaultDeepContentTidyModal.tsx}`）**：
  - `VaultDeepContentTidyModal` 透传 `categories?: readonly VaultCategoryView[]` 至 `buildDeepTidyPrompt()`，自动注入 `## 当前知识库分类体系`（10 类种子 + 当前自定义类 `id`/`label`/`aliases`）与防碎裂规则（`≥2` 篇独立领域才可先调用 `knowledge_manage_categories(action="create")`，严禁单篇造新类）。





## 项目空间「当前阶段目标与具体事项」（T907 / #350）

- **课题目标与事项区块（`v2/projects/{ProjectGoalsSection.tsx,ProjectGoalItemRow.tsx,project-goals.css}`）**：
  - 挂载于 `ProjectOverviewTab.tsx` 的 `SessionsSection` 上方（`group.daily` 日常空间不渲染），数据源为 `useProjectMeta(cwd)`（`.pi/project-space.json` 的可选字段 `goal` / `items`，零新增 IPC，复用 `projectSpace.getProjectMeta / setProjectMeta`）。
  - Props：`{ group: SidebarProjectGroupData }`；目标编辑采用原生 `<textarea>` 配合 `field-sizing: content`（失焦或 `Cmd/Ctrl+Enter` 保存）；事项快捷新增采用 IME-safe `<form>` 回车提交，逐条支持状态循环切换（`todo → in_progress → done → todo`）、行内编辑 `title / doneMeans / notes`、删除与「发起会话」（经 `startSessionFromProjectItem` 切到新草稿并预填 `useDraftStore` 文本 + 派发 `COMPOSER_FOCUS_EVENT`）。
  - 联动：`ProjectSidePane` 右栏「进行中事项」优先合并展示用户填写的未完成事项（`in_progress` 优先于 `todo`）并以 `MetaTag` 区分来源（课题清单 / 会话事项）；`ProjectsView` 概览 KPI 摘要同步反映未完成事项数。
  - 复用模板：`CountBadge`、`FilterPillGroup`、`StatusChip`、`MetaTag`、`V2Button`（`size="sm"` / `size="xs"`，8px 圆角）、`pushToast`。

## 子 Bot 权限来源与 SSH 主机授权（T922b / #387）

- **权限确认卡与 ask 卡（`v2/permission-view.ts`、`v2/blocks/PermissionCard.tsx`、`components/chat/InlineAskCard.tsx`）**：请求可带 `source: { botName, taskSummary? }`；旧 `[bot]` 标题前缀仍可识别。权限卡头部显示 Bot，正文显示短任务摘要；ask 卡标题保留来源名并在题目前显示结构化任务摘要。
- **会话授权动作**：`PermissionRequest.sessionScope === "ssh-host-routine"` 时沿用同一 `PermissionCard` 动作行，显示“本会话允许（此主机常规命令）”；此类请求为 `sessionOnly`，不提供项目长期记忆。不可逆命令使用显式逐次确认，只显示拒绝 / 允许。
- **对接契约**：`PermissionRequest` / `AskRequest` 由 shared 的 `SessionRequestSource` 传递来源；来源登记、有效权限和 SSH 主机授权键由 backend 按 child session ID 管理。没有新增页面或弹层。
- **复用模板**：沿用既有 `PermissionCard`、`InlineAskCard`、`StatusChip`、`V2Button` 与当前权限确认动作行，不另造确认面板。

## 子 Bot 实时单行卡与活跃悬浮胶囊（T920b / #384）

- **主流折叠卡（`conversation/SubagentRunPreview.tsx`、`SubagentDispatchCard.tsx`）**：
  - `<SubagentRunsStrip runs outputs? chain? />` 在过程块与独立历史消息中共用；每个 `<SubagentDispatchCard run output? onInspect />` 以 `runId` 标记定位，默认显示单行状态、更新数/步数、`main → bot`、动作或结果摘要与耗时。
  - 展开区分交办任务书（brief / task / reviewFiles）、最多 12 条脱敏实时活动（默认最近 4 条）与结果/产物；私有 thinking 不进入共享活动投影或 DOM；`onInspect` 打开现有 `BotChainInspectorModal`。
- **输入框上方活跃胶囊（`conversation/ActiveSubagentsPill.tsx`、`blocks/ConversationBlock.tsx`）**：
  - Props：`{ runs: readonly SubagentRunUi[] }`，数据来自当前会话 `transcript.streaming.subagentRuns`；没有运行中子 Bot 时返回 `null`，不占布局。
  - `ActionChip` 居中挂在 `.v2-convo-foot`、`ResearchComposer` 上方；`PopoverCard` 原生 Popover + CSS Anchor Positioning 在上方列出运行项。点条目按 `runId` 定位并高亮 `data-subagent-run-id` 卡片，查看按钮复用签名交接 Inspector。
- **共享接口与动作**：`SubagentRunUi` 承载 `runId/status/brief/reviewFiles/stepCount/currentAction/recentActivities/lastActivityAt/verdict/blockingCount/artifactPaths`；数据由 shared transcript reducer 按 `runId` 合并。卡片计时器仅在运行态建立，卸载或终态后清除。
- **复用模板**：`ActionChip`（药丸触发器）、`PopoverCard`、`StatusChip`、`MetaTag`、`V2Button`；活动行和卡片使用 `drone-tokens.css` 语义色与细线样式。

## 会话整体 UI 自检与长会话打磨（T923 / Item #385 阶段 3）

- **运行态、过程块与长思考**（`v2/blocks/ConversationBlock.tsx`、`v2/conversation/{ProcessBlock.tsx,step-text.ts,convo-polish.css}`、`components/chat/MetaGroup.tsx`、`v2/conversation/acp-thinking.css`）：`agentActive || streaming || activeSubagentCount > 0` 是本轮运行态；当前轮内已结束阶段仍用中性「已完成步骤 · N 步」，结束态才显示完成。过程块用整行原语按钮和 `aria-expanded` 折叠；可见且运行中的进度轨才启动流光，`prefers-reduced-motion` 停止动画。ACP 思考正文、计划与结构化思考总区均限高 240px 并由总区统一滚动；工具或子 Bot 开始时自动收起长思考；用户在运行期手动重开后保留其展开态。
- **任务清单与交付区块**（`v2/conversation/{PaneProgress.tsx,SyncPanel.tsx,WorkspaceFileTree.tsx,deliverables-model.ts,DeliverablesPanel.tsx,deliverables-panel.css}`）：`TodoChecklist({ todos })` 默认显示 4 条，短标题带完整 `title`，完成状态用对勾而非删除线；`collectDeliverableItems(messages, streamingRuns, processArtifacts)` 去重主会话交付、旧过程产物与完成子 Bot `artifactPaths`，`groupDeliverables(items)` 按主干归组版本并按最近项排序；`DeliverablesPanel({ groups })` 首屏显示 4 组，版本历史用原生 `details`。树内只保留语义色点标。`SyncPanel` 复用 `Fold`、`CountBadge`、`V2Button`，文件预览复用 `localResourceHref` / `openResourcePreview`。
- **会话事件与长会话导航**（`shared/src/{session.ts,transcript/{mapping.ts,process-rows.ts,types.ts,reducer.ts}}`、`backend/src/{session/messages.ts,services/session-control.ts}`、`components/chat/{SessionEventDivider.tsx,session-event-divider.css,SessionMinimap.tsx,session-minimap.css,MessageList.tsx}`）：Pi 的 `compaction` / `model_change` / `context_edit` 历史条目映射为 `UIMessage.system.sessionEvent`；成功的 live `setModel` 由 `SessionControlService` 经会话事件通道追加同型分割线，恢复会话时不投影初始模型选择；中止轮在回放与 live 行规约后统一插入分割线。连续错误轮成功恢复时合并为单条事件，工具结果精简提示按同一用户轮次聚合。`SessionMinimap` 每条用户轮次显示序号、时间、首句预览，点击未挂载轮次时先扩窗；「回到底部」用 `V2Button` 锚定消息流右下安全边缘。
- **模型显示与额度摘要**（`components/chat/AssistantMessage.tsx`、`v2/blocks/ConversationBlock.tsx`、`v2/shell/{WorkbenchStatusBar.tsx,workbench-status-bar.css}`）：顶栏与助手头复用 `resolveModelDisplay(effective, models, t)`，原始模型 ID 放 `title`；底边栏去除项目/模型重复项。额度摘要按当前 Provider 与模型优先挑选，百分比使用「已用」，其他订阅折叠到 `PopoverCard`。
- **复用模板**：`V2Button`（动作与回底按钮，8px）、`StatusChip`、`MetaTag`（子 Bot 产物来源）、`CountBadge`、`Fold`、`PopoverCard`；新增样式仅在独立样式表，所有颜色从 `drone-tokens.css` 语义 Token 读取。

## 附属可读可编辑子会话主视图与 Handoff v2 回执（T924c / #388）

- **实时生命周期投影（`stores/subagent-sessions.ts`、`hooks/use-session-event-bridge.ts`）**：
  - 消费宿主 `sessions:event` 中的 `subagent_lifecycle` 增量，经 `@drone/shared` 的 `mergeSubagentLifecycleUpdate` 按 `runId + revision` 单调投影到 `useSubagentSessionsStore.lifecycleByParent[parentSessionId]`。
  - `mergeRunsWithLifecycle(runs, lifecycleRuns)` 同步更新 `SubagentRunsStrip` 与 `ActiveSubagentsPill`，实时高亮 `blocked`（待介入）与 `stopped_without_report`（未交回执）。
- **附属子会话主视图（`conversation/SubagentSessionView.tsx`、`SubagentSessionComposer.tsx`、`SubagentHandoffCard.tsx`、`subagent-session-view.css`）**：
  - 挂载点：`ConversationBlock.tsx` 在 `activeSubagent.parentSessionId === sessionId` 时同平面切换为 `<SubagentSessionView active parentTitle />`（零弹窗遮罩、不污染左侧普通项目会话列表；`SidebarSessions` 与 `projects.ts` 过滤 `sessionKind === "subagent"`）。
  - 顶栏含「← 返回父会话」（支持 IME-safe `Escape` 返回）、父会话面包屑、`SubagentAvatar` + Bot 名 + `MetaTag`、`StatusChip` 生命周期态、耗时/步数与「停止子 Bot」动作。
  - 消息流复用 `<MessageList sessionId={active.childSessionId} />` 直连宿主 live `AgentSession`；底栏 `<SubagentSessionComposer />` 在 `resumable` 态提供 `Segmented`（`steer` / `followUp`）、3 条队列上限计数与 `field-sizing: content` + IME-safe 回车提交，只读历史归档展示 `InlineBanner`。
  - `<SubagentHandoffCard run cwd? compact? />` 展示 Handoff v2 结构化回执（`outcome`、`needsInputReason`、`artifacts`、`checksRun`、`reportPath`、`summary`），点击产物/报告经 `useUiStore.openResourcePreview` 预览。
- **复用模板**：`WorkbenchShell`、`MessageList`、`SteeringBubble`、`V2Button`、`Segmented`、`StatusChip`、`MetaTag`、`CountBadge`、`InlineBanner`、`drone-tokens.css` 语义 Token。
