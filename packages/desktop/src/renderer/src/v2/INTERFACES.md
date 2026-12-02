# V2 界面接口说明

每做完一组界面在这里补一节：这组由哪些积木组成、对外接口（props / store / 动作函数）、用了哪些共用模板。
同类界面优先复用下面「共用模板」，不再各写一套。

## 共用模板

| 模板 | 接口 | 用在哪里 |
| --- | --- | --- |
| 菜单（右键 / 下拉 / 账户） | `useContextMenuStore.getState().open(x, y, groups)`；`groups: ContextMenuItem[][]`，项 `{ id, label, onSelect, danger?, disabled?, checked? }` | 会话、项目右键；排列方式；账户菜单；「移动到」二级菜单（在原坐标再 `open` 一次） |
| 输入弹窗 | `useContextMenuStore.getState().askText({ title, initial, confirmLabel, onSubmit })`，由 `blocks/DialogLayer` 渲染 | 会话重命名、项目重命名、设置称呼 |
| 确认弹窗 | `askConfirm({ title, body?, confirmLabel, danger? }): Promise<boolean>`（`confirm-store.ts`），不用系统 `window.confirm` | 删除会话、删除项目 |
| 提示条 | `pushToast(severity, titleKey, detail?)`，由 `blocks/ToastStack` 渲染，detail 支持轻量 Markdown | 会话已移动、操作失败、插件通知 |
| 弹层正文 | `<PopupText text />`（`popup-text.ts`：段落 / 加粗 / 行内代码 / 列表 / 代码块；不渲染链接与 HTML） | 确认弹窗正文、提示条说明、权限卡说明 |
| 外观 | `popups.css`（范围 `:root[data-ui="v2"]`，系统无衬线字体，等宽只给命令与路径） | 以上全部，以及 ModalDialog / ActionSurface / 设置窗壳体 |

## 首页（`blocks/HomeBlock`）

- 挂载旧主页 `EmptyState`，关掉 `discovery` / `cards` / `pluginSections`。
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
