---
name: desktop-computer-use
description: 在后台无打扰地操控本地桌面应用（GraphPad Prism、Origin、IGV、PyMOL、Excel、微信、浏览器等）。遵循程序化优先、零抢焦点、先树后点、稳态等待与诚实回报原则。
metadata:
  domain: external-apps
---

# Desktop Computer Use（后台无打扰操控规范）

## 1. 程序化优先（最后手段原则）
- 凡是能通过终端脚本、文件系统读写、Python/R 数据处理、CLI 或公开 API 完成的任务，**一律优先程序化路径**，不要动用桌面 GUI。
- 仅当目标软件无 CLI/API（如 GraphPad Prism、Origin、IGV、PyMOL、桌面微信、专有仪器控制界面）或用户明确要求操作某桌面窗口时，才启用 `agent-desktop` MCP 工具。

## 2. 零抢焦点硬红线（PM-192）
- **绝对禁止**使用 `open -a`、`open -b`、AppleScript `activate`、`--headed` / `headed: true` 或 `focus_window` 抢夺用户前台窗口与物理鼠标。
- 所有观察与交互一律走默认后台无头路径，明确传递目标 `window_id` 或 `app` 标识。

## 3. 标准科研桌面闭环（先树 → 语义操作 → 稳态等待 → 验证）
1. **发现窗口**：先调用 `desktop_list_windows` 锁定目标 `window_id` 与窗口标题；切勿盲猜坐标。
2. **语义优先**：调用 `desktop_snapshot`（优先交互模式 `-i`）读取无障碍树，使用稳定 `@snapshotID:eN` ref 执行 `desktop_click` / `desktop_type` 等操作。
3. **无 AX 树兜底**：若目标为自绘/Canvas/OpenGL 科研软件（如 PyMOL、IGV、Origin 绘图区）导致无障碍树缺失控件，改用 `desktop_screenshot` 定位后，使用后台窗口相对坐标 `desktop_mouse_click`（携带 `window_id` 与 `window_xy`），不要切前台点击。
4. **动作后稳态等待（PM-115）**：点击、输入或触发导出/渲染后，先用 `desktop_wait` 等待目标元素或画面进入稳态，再重新 `desktop_snapshot` 或截图验收；禁止连续盲点。
5. **文本防丢字**：输入长文本或公式后，复核输入框内容或关注 `TEXT_DROPPED` 提示，必要时分片确认。

## 4. 权限缺失与失败回报
- 收到 `ax_not_granted`、`sc_not_granted` 或引擎未就绪错误时，**立即停止重试**，告知缺失权限并引导至「设置 → 外观与桌面 → 桌面操控」授权。
- 若窗口受系统保护（如 Windows UIPI 提权窗口）或后台控件不可达，诚实回报原因并给替代方案，**绝不**切前台强行重试。
