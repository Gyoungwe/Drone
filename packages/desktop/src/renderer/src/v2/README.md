# 界面 V2

从几乎空白起步、积木式逐步搭建的新外壳。旧界面（`../App.tsx`）原样保留作后备。

## 启动

- `npm run dev:v2`：开发版进入 V2（`DRONE_UI=v2`）。
- `npm run dev:v2:tencil`：同上并开启 Tencil 联动与发送。
- 不设 `DRONE_UI` 时（含打包产物）仍是旧界面。

## 规矩

- **视觉规范**：`docs/design/visual-language.md`（重写前过自检清单）；做完一组界面在 `INTERFACES.md` 补接口说明，同类界面复用其中的共用模板。
- 每组界面做完在 [`INTERFACES.md`](INTERFACES.md) 补接口说明；同类界面先用其中的共用模板。
- 新积木放 `blocks/`，一块一个文件，参考 `blocks/HomeBlock.tsx`。
- 界面默认从零写，可用全局 CSS 变量（亮暗跟随系统）和字体；负责人点名复用的旧界面组件可直接挂载（目前：主页 `EmptyState`、左侧边栏 `WorkbenchNav`）。
- 主区路由在 `v2-route.ts`：侧栏入口对应的页面没搭时显示 `blocks/NotBuiltBlock.tsx`；搭好一块就在路由里接上并删掉对应的「还没搭」分支。
- 弹层（提示条 / 确认与输入弹窗 / 权限卡 / 右键菜单 / 居中弹窗）统一走 `popups.css`：系统无衬线字体，等宽只给命令与路径；正文用 `blocks/PopupText.tsx` 的轻量 Markdown（段落、加粗、行内代码、列表、代码块，不渲染链接与 HTML）。
- 启动链路与确认请求用共享 hooks：`hooks/use-app-bootstrap.ts`、`hooks/use-confirm-requests.ts`。
- 数据层照用：需要数据时直接用现有 `stores/*` 与 `window.pi`。
- 样式放 V2 自己的 CSS（`v2.css` 或积木旁），类名以 `v2-` 开头。

## 安全底线

V2 主页的输入框能发起会话，因此 `blocks/ConfirmLayer.tsx` 已接入审批坞、内联提问卡、问询抽屉、信任确认，
与旧界面同一套组件和订阅。任何积木都不得绕开或卸掉确认层；发版前 V2 必须覆盖这些确认。
