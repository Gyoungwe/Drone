# 界面 V2

桌面端唯一的界面外壳：`main.tsx` 直接渲染 `AppV2`，旧界面已删除（T726）。

## 启动

- `npm run dev`：开发版（打包产物同样是 V2）。
- `npm run dev:tencil` / `npm run dev:tencil:send`：开启 Tencil 联动（后者允许发送）。

## 规矩

- **视觉规范**：`docs/design/visual-language.md`（重写前过自检清单）；做完一组界面在 `INTERFACES.md` 补接口说明，同类界面复用其中的共用模板。
- 每组界面做完在 [`INTERFACES.md`](INTERFACES.md) 补接口说明；同类界面先用其中的共用模板。
- 新积木放 `blocks/`，一块一个文件，参考 `blocks/HomeBlock.tsx`。
- 界面默认从零写，可用全局 CSS 变量（亮暗跟随系统）和字体；沿用的老组件照原位置保留（主页 `HomeGreeting`、左侧边栏 `WorkbenchNav`、消息列表 `MessageList`、确认层的 `AskDialog` / `TrustDialog` / `InlineAskCard` / `useApprovalDock` 等）。
- 主区路由在 `v2-route.ts`：侧栏入口对应一块积木（含项目空间 `projects/`）；V2 没有落脚处的旧视图值（插件页）回到聊天。插件自带界面、快捷键、全局搜索等旧界面能力不补。
- 弹层（提示条 / 确认与输入弹窗 / 权限卡 / 右键菜单 / 居中弹窗）统一走 `popups.css`：系统无衬线字体，等宽只给命令与路径；正文用 `blocks/PopupText.tsx` 的轻量 Markdown（段落、加粗、行内代码、列表、代码块，不渲染链接与 HTML）。
- 启动链路与确认请求用共享 hooks：`hooks/use-app-bootstrap.ts`、`hooks/use-confirm-requests.ts`。
- 数据层照用：需要数据时直接用现有 `stores/*` 与 `window.pi`。
- 样式放 V2 自己的 CSS（`v2.css` 或积木旁），类名以 `v2-` 开头。

## 安全底线

V2 主页的输入框能发起会话，因此 `blocks/ConfirmLayer.tsx` 已接入审批坞、内联提问卡、问询抽屉、信任确认，
沿用原有的确认组件和订阅。任何积木都不得绕开或卸掉确认层。
