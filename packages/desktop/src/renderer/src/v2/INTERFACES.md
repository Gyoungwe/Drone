# V2 界面接口说明

每做完一组界面在这里补一节：这组由哪些积木组成、对外接口（props / store / 动作函数）、用了哪些共用模板。
同类界面优先复用下面「共用模板」，不再各写一套。视觉规范见 `docs/design/visual-language.md`（重写前先过其中的自检清单）。

## 共用模板

| 模板 | 接口 | 用在哪里 |
| --- | --- | --- |
| 弹窗卡片 | `<EditorialModal open title onClose? subtitle? tone? showTopAccentBar? badgeText? leadingMark? size? footerHint? actions? footer? role? blockEnter? onSubmit? testId?>`（`components/ui/EditorialModal.tsx`）；`tone: "default"\|"ok"\|"warn"\|"err"\|"working"`，`size: "sm"\|"md"\|"lg"`，`actions: { label, variant?: "primary"\|"secondary"\|"destructive", type?, autoFocus?, disabled?, onClick }[]`；不传 `onClose` = 必须作答 | 所有居中弹窗：确认 / 输入、信任确认、登录、技能源、插件批量、包确认、技能移除（旧 `ModalDialog` 已退役） |
| 菜单（右键 / 下拉 / 账户） | `useContextMenuStore.getState().open(x, y, groups)`；`groups: ContextMenuItem[][]`，项 `{ id, label, onSelect, danger?, disabled?, checked? }` | 会话、项目右键；排列方式；账户菜单；「移动到」二级菜单（在原坐标再 `open` 一次） |
| 输入弹窗 | `useContextMenuStore.getState().askText({ title, initial, confirmLabel, onSubmit })`，由 `blocks/DialogLayer` 渲染 | 会话重命名、项目重命名、设置称呼 |
| 确认弹窗 | `askConfirm({ title, body?, confirmLabel, danger? }): Promise<boolean>`（`confirm-store.ts`），渲染为弹窗卡片模板（danger → 红字按钮 + 「不可逆」），不用系统 `window.confirm` | 删除会话、删除项目 |
| 提示条 | `pushToast(severity, titleKey, detail?)`，由 `blocks/ToastStack` 渲染，detail 支持轻量 Markdown | 会话已移动、操作失败、插件通知 |
| 弹层正文 | `<PopupText text />`（`popup-text.ts`：段落 / 加粗 / 行内代码 / 列表 / 代码块；不渲染链接与 HTML） | 确认弹窗正文、提示条说明、权限卡说明 |
| 外观 | `popups.css`（范围 `:root[data-ui="v2"]`，系统无衬线字体，等宽只给命令与路径） | 提示条、权限卡、右键菜单，以及 ActionSurface 抽屉 / 设置窗壳体（居中弹窗样式在 `components/ui/editorial-modal.css`） |
| 品牌锁字 | `<WordmarkLockup size? eyebrow? title? subtitle? status? />`（`components/ui/WordmarkLockup.tsx`；`size: "hero" \| "compact"`，`status: "loading" \| "done" \| "idle"` 决定状态点颜色） | 启动动画（hero）；后续新任务首页、关于页用 compact |
| 地平线细线 | `<HorizonProgressLine variant?="rolling" \| "flat" className? />`（`components/ui/HorizonProgressLine.tsx`；曲线取启动动画的 `horizonPoint`，1px、语义细线色、两端渐隐；`horizonPath(variant)` 纯函数）。进度流光待建 | 新任务首页输入框下的草坪线；后续长任务进度、索引进度 |

## 首页（`blocks/HomeBlock`）

- 结构（视觉规范 Part III）：`WordmarkLockup size="compact"`（eyebrow = 日期，`status` 有模型时 `done` 否则 `idle`，subtitle = `home.v2Subtitle`）
  → 衬线时钟 / 问候（`font-serif-sc`，时钟 `tabular-nums`）→ `Composer centered` → `HorizonProgressLine`（静态草坪线）→ `ProjectBranchPicker`。
- 复用旧主页的纯函数 `greetingSlot / formatClock / formatDateLine`（`chat/EmptyState` 导出）；不挂 `EmptyState`，不要每日发现、主页卡片、插件主页区。
- 去框化：`.v2-home .project-picker-icon` 去掉项目图标的方框与底色。
- 主区路由 `v2-route.ts`：`resolveV2Route(view, showEmpty)` → 主页或「还没搭」页（`blocks/NotBuiltBlock`）。

## 确认层（`blocks/ConfirmLayer`）

- `useConfirmRequests(sessionId)`（共享 hook）：问询、信任请求的订阅与应答。
- 权限卡 `blocks/PermissionCard`：状态与应答链 `useApprovalDock(sessionId)`（与旧审批坞共用）；
  展示结构 `toPermissionView(request)` → `{ action, heading?, agent?, risk, subject, rule?, notes }`。

## 侧栏 · 项目（`blocks/SidebarProjects`）

- 挂载：`<WorkbenchNav counts={false} sessions={<SidebarProjects />} />`（`sessions` 插槽，不传用旧列表）。
- 数据：`useSidebarSessionsData()`（与旧侧栏共用）→ `arrangeProjectGroups(groups, prefs, locale)`（日常置顶 / 移除过滤 / 显示名 / 排序）。
- 偏好：`useSidebarPrefs`（`sidebar-prefs.ts`，localStorage `drone.v2.sidebar`，逐字段校验）
  `{ sort: "recent" | "name" | "count", aliases, hidden, nickname }`；动作 `setSort / setAlias / hide / setNickname`。
- 动作（`project-actions.ts`）：`moveSessionTo(session, { cwd, label })`、`buildProjectMenu(group, t)`、`buildSortMenu(sort, t)`、`buildMoveMenu(session, groups)`；
  会话菜单 `buildSidebarSessionMenu(session, t, onMove?)`（`session-menu.ts`）。
- 拖动：会话行 `dataTransfer` 类型 `SESSION_DRAG_TYPE`（值为 sessionId），项目行接收并调用 `moveSessionTo`。
- 后端：`pi.moveSessionToProject(sessionId, sessionFile, targetCwd) → { sessionFile }`（SDK 分叉到目标目录 → 回读 → 删除原会话；失败撤掉副本）。

## 侧栏 · 账户（`blocks/AccountFooter`）

- 挂载：`<WorkbenchNav account={<AccountFooter />} />`（`account` 插槽，不传用旧的设置 / 帮助 / 关于菜单）。
- 显示：称呼首字头像 + 称呼（`useSidebarPrefs.nickname`，空则「未设置称呼」）+ `Drone {appInfo.version}` + 有更新时的提示点。
- 菜单（菜单模板）：`buildAccountMenu(updateState, appInfo, t)` → 设置称呼… / 通用·外观·模型·权限（`useSettingsStore.openWith`）/ 更新项 / 关于 Drone；
  更新项 `updateMenuItem(state, appInfo, t)` 随 `useUpdateStore` 状态变化；`accountMenuHeight(groups)` 用于在按钮上方展开。

## 启动动画（`components/shell/SplashHost`，新旧外壳共用）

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
