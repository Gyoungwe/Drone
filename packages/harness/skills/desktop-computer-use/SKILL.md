---
name: desktop-computer-use
description: 后台无打扰操控本地桌面应用（GraphPad Prism、Origin、IGV、PyMOL、Excel、微信、浏览器等）。遵循程序化优先、零抢焦点、先查应用再带 app、稳态等待与诚实回报原则。
metadata:
  domain: external-apps
---

# Desktop Computer Use（后台无打扰操控规范）

## 1. 程序化优先（最后手段原则）
- 凡能通过脚本、文件读写、Python/R、CLI 或公开 API 完成的任务，**一律优先程序化路径**，不动用桌面 GUI。
- 仅当目标软件无 CLI/API（如 GraphPad Prism、Origin、IGV、PyMOL、桌面微信、仪器控制界面）或用户明确要求操作本地窗口时，才使用 `agent-desktop` MCP 工具。

## 2. 零抢焦点硬红线（PM-192）
- **严禁**使用 `open -a`、`open -b`、AppleScript `activate`、`--headed` / `headed: true`、`focus_window` 或拉起通知中心/控制中心等系统面板抢占用户前台窗口与物理鼠标。
- 所有观察与交互一律走默认后台路径。

## 3. 标准科研桌面闭环
1. **先 `desktop_list_apps` 再带 `app`**：先调 `desktop_list_apps` 获取目标 `app` 名称或 Bundle ID；后续调 `desktop_list_windows`、`desktop_snapshot`、`desktop_screenshot` **必须始终显式传 `app`**，严禁无 `app` 调 `desktop_list_windows` 或仅传 `window_id` 调 `desktop_screenshot`（避免 macOS root 进程 `PROC_PIDTBSDINFO` 权限报错）。
2. **语义优先与重型窗口防超时**：优先 `desktop_snapshot` 拿稳定 `@snapshotID:eN` ref 再执行 `desktop_click` / `desktop_type`。遇 Electron/浏览器等复杂窗口时，优先用 `desktop_find` 精准定位，或为 `desktop_snapshot` 显式传 `timeout_ms: 12000`、`max_depth: 6`、`compact: true`。
3. **动作后稳态等待（PM-115）**：点击、输入或触发渲染后，先用 `desktop_wait` 等待稳态再复核；禁止连续盲点。输入长文本/公式后复核内容并关注 `TEXT_DROPPED`。

## 4. 系统限制与诚实回报
- 收到 `ax_not_granted`、`sc_not_granted` 或引擎未就绪时**立即停止重试**，引导至「设置 → 外观与桌面 → 桌面操控」授权。
- macOS 遇 `covering_window`、`POLICY_DENIED` 或窗口位于另一 Space 无法截屏时，以及 Windows UIPI 提权窗口受限时，**严禁**强行切前台或死循环盲点，应诚实说明系统限制，由用户决定切回当前桌面或改用程序化路径。
