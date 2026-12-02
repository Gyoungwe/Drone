# 界面 V2

从几乎空白起步、积木式逐步搭建的新外壳。旧界面（`../App.tsx`）原样保留作后备。

## 启动

- `npm run dev:v2`：开发版进入 V2（`DRONE_UI=v2`）。
- `npm run dev:v2:tencil`：同上并开启 Tencil 联动与发送。
- 不设 `DRONE_UI` 时（含打包产物）仍是旧界面。

## 规矩

- 新积木放 `blocks/`，一块一个文件，参考 `blocks/Placeholder.tsx`。
- 界面从零写：不引入旧界面组件；可用全局 CSS 变量（亮暗跟随系统）和字体。
- 数据层照用：需要数据时直接用现有 `stores/*` 与 `window.pi`。
- 样式放 V2 自己的 CSS（`v2.css` 或积木旁），类名以 `v2-` 开头。

## 安全底线

一旦 V2 里能发起会话或运行工具，**必须先接入**审批坞、提问卡、信任确认，否则请求会无人应答。
可复用 `components/session/ApprovalDock.tsx`、`components/chat/InlineAskCard.tsx`、
`components/session/TrustDialog.tsx` 的确认语义。发版前 V2 必须覆盖这些确认。
