# 开发态 Tencil 标记与联动修改（T709）

[Tencil](https://tencil.dev)（npm `tencil`，Apache-2.0，仅 `packages/desktop` 开发依赖）让人在运行中的渲染端按 `C` 点选界面元素、写说明。Drone 的接法只用来**收集标记**：每条标记连同组件名、源码位置、DOM 摘要、截图和说明写进一个目录，交给视觉设计总监对照 Stitch 稿处理。

两种用法：

| 用法 | 命令 | 行为 |
|---|---|---|
| 只标记（默认） | `npm run dev:tencil` | 硬闸拦下所有发送，agent 只读，不改代码 |
| 联动修改 | `npm run dev:tencil:send` | 额外设 `DRONE_TENCIL_ALLOW_SEND=1`：点 `Send N` 或在线程里回复会交给本机 Claude Code，由它直接改当前工作区代码，热更新即时可见 |

只在 `npm run dev:tencil`（`DRONE_TENCIL=1` 的 `electron-vite dev`）里生效。默认 `npm run dev`、所有 `electron-vite build` 和安装包都不会加载 `tencil`，也不改 CSP。

## 组成

```
渲染端 overlay ──▶ 转发口 127.0.0.1:4748 ──▶ Tencil daemon 127.0.0.1:4747
   (按 C 点选)      (Vite 开发插件，硬闸+记录)     (tencil start，Claude Code 只读)
                         │
                         └─▶ $DRONE_TENCIL_MARKS/marks.jsonl + <标记 id>-<n>.jpeg
```

- `packages/desktop/scripts/tencil-dev.ts`：只在 serve 且 `DRONE_TENCIL=1` 时动态加载 `tencil/vite`，并且只在这一条链路上给 CSP 放行转发口和 Tencil 的内联加载脚本（按 sha256 放行，不开 `'unsafe-inline'`）。`index.html` 原文和生产 CSP 不变。
- `scripts/tencil-tap.ts`：本机转发口。HTTP 原样转给 daemon；WebSocket 中 overlay 发出的每条消息都要先过硬闸，再转发（帧编解码见 `tencil-ws.ts`）。
- `scripts/tencil-gate.ts`：**硬闸，默认开启。** 只有显式设 `DRONE_TENCIL_ALLOW_SEND=1`（`dev:tencil:send`）时，`drafts.send`、`thread.reply` 原样转给 daemon，并在 `marks.jsonl` 记一行 `kind: "send"`；其余未列入白名单的类型仍然拦下。 按 Tencil 0.15.2 协议核对过消息类型：`thread.create` 一律改写成排队草稿（`draft: true`，并去掉续接已有 agent 会话的 `providerThreadId`）后再转发；`drafts.send`、`thread.reply` 以及任何不在白名单里的类型都不转发，只在 `marks.jsonl` 记一行 `kind: "blocked-send"`。所以不管按什么键，都不会有提示交给 agent。
- `scripts/tencil-marks.ts`：把 `thread.create`/`thread.edit` 追加成 `marks.jsonl` 的一行，截图解码后存到同一个目录。

## 一次性准备

Tencil 要连上一个 agent，overlay 的输入框才可用。用 Claude Code，权限设成 `approval-required`：需要批准的工具一律拒绝，agent 只能读不能写，也不能执行命令。

```sh
# 保持平时的 Claude Code 环境（如 CLAUDE_CONFIG_DIR）；npm 走代理
npx tencil start --provider claude-code --runtime-mode approval-required
npx tencil status          # 看 daemon 和项目
npx tencil stop            # 用完停掉
```

- 第一次启动时 Tencil 会把 Claude Agent SDK（约 250 MB，含 Claude Code）装到 `~/.config/tencil/claude-code/`。
- 不要运行不带参数的 `npx tencil`、`tencil setup` 或 `tencil init`：它们会装登录自启服务，还会改项目文件。Drone 的接入已经由 `dev:tencil` 完成。
- 只标记时不要用 `full-access` 或 `auto-accept-edits`：这两种模式下 agent 能改代码。

## 联动修改

1. daemon 改用 `auto-accept-edits`：agent 能改文件，但需要批准的命令一律拒绝，不能执行命令。**不要用 `full-access`**（能执行任意命令）。

   ```sh
   npx tencil start --provider claude-code --runtime-mode auto-accept-edits
   ```

2. 在要改的分支工作区（如 `Drone-worktrees/drone-design`）里启动 `npm run dev:tencil:send`，终端会额外警告 `DRONE_TENCIL_ALLOW_SEND=1`。
3. 点选元素、写说明、点 `Send N`。改动直接落在 daemon 绑定的项目目录，也就是启动开发版的这个工作区，不会碰主检出。先用 `npx tencil status` 确认项目指向它。
4. 标记照常写进 `marks.jsonl`，每次发送多记一行 `kind: "send"`。
5. agent 不提交。改完由开发者用 `git diff` 看改动，交经理评审后再提交；不需要的改动自行还原。用完 `npx tencil stop`，平时回到 `dev:tencil` 或 `approval-required`。

## 启动

在**独立的分支工作区**里启动，不要在主检出里启动：

```sh
cd <工作区>/packages/desktop
DRONE_TENCIL_MARKS=<标记目录> npm run dev:tencil
```

终端会打印 `[tencil] 标记写入 <目录>/marks.jsonl`。

| 环境变量 | 默认值 | 作用 |
|---|---|---|
| `DRONE_TENCIL_MARKS` | `<仓库>/.local/ui-feedback/tencil-marks` | 标记和截图写到哪里 |
| `TENCIL_PORT` | `4747` | Tencil daemon 端口（和 `tencil start --port` 一致） |
| `DRONE_TENCIL_TAP_PORT` | `4748` | 转发口端口；CSP 只放行这个端口 |

开发窗口要能启动，main 进程里的 `__dirname` 得先换成 `import.meta.dirname`（T707；本单已在 `index.ts`、`bundled-resources.ts`、`ui-plugins/plugin-dirs.ts` 里做了等价的最小修复，打包态路径不变）。

## 怎么标

1. 在开发窗口里按 `C`，鼠标悬停时会显示「组件名 · 标签」，点一下要标的元素。
2. 可以点输入框下方的层叠图标（**Batch**）打开排队模式，界面会和实际行为一致。不打开也没关系，硬闸会把每条标记都改成排队草稿。
3. 想附截图就点相机图标（显示为 *Screenshot attached*）。
4. 写说明，按 Enter。元素上会出现编号圆点，工具栏会显示 `Send N`。
5. 只标记时，点 `Send N` 或在线程里回复都**不会**发给 agent：硬闸拦下后只在 `marks.jsonl` 记一行 `blocked-send`，按钮看起来没有反应，属于正常现象。即便绕过硬闸，daemon 侧的 agent 也只读。

改已排队的说明，也会追加一行 `kind: "edit"` 记录。

## 标记落在哪

`<标记目录>/marks.jsonl`，一行一条：

```json
{"at":"2026-12-01T19:27:19.243Z","kind":"mark","id":"2971eff5-…","pageUrl":"http://localhost:5173/",
 "note":"研究卡片标题间距太挤",
 "components":[{"name":"EmptyState","source":"src/components/chat/EmptyState.tsx:33:4"},
               {"name":"ChatMain","source":"src/components/chat/ChatMain.tsx:10:48"},{"name":"App","source":"src/App.tsx:201:9"}],
 "selector":"article:nth-of-type(1) > button:nth-of-type(1) > span:nth-of-type(1)","text":"研究",
 "html":"<span class=\"flex items-start justify-between gap-2\">…2 elements…</span>",
 "rect":{"x":296.5,"y":466.1,"width":258,"height":40},
 "screenshots":["<标记目录>/2971eff5-…-1.jpeg"]}
```

- `components` 从内到外排列。`source` 是该组件**在父组件里被渲染的那一行**（React owner stack），路径相对 `packages/desktop/src/renderer`。悬停标签里的组件名（如 `HomeCards`）就是这一行上被渲染的组件。
- 截图是 overlay 截的元素图，文件名为 `<标记 id>-<序号>.<扩展名>`。
- Tencil 自己也会把排队的标记（不含截图）存在 `~/.config/tencil/projects/<工作区名>-<hash>.json`，状态为 `draft`。

## 哪些能标

能标：渲染端 DOM 里的所有元素，包括模态框、审批栏、确认卡片、抽屉、菜单。

标不到：不在 DOM 里的原生对话框。遇到这类对话框时，请截系统截图并口头说明：

| 对话框 | 位置 |
|---|---|
| 插件后台权限确认（含「开始执行这个任务？」） | `packages/desktop/src/main/ui-plugins/runtime-host.ts` 的 `dialog.showMessageBox` |
| 插件申请目录选择框（只读、二进制状态读写等） | `runtime-host.ts` 的 `selectDirectories` → `showOpenDialog` |
| 授权插件写入暂存输出的目录 | `runtime-host.ts` 的 `selectStagedOutputDirectory` |
| 插件策略审批（启动确认） | `packages/desktop/src/main/ui-plugins/policy-approval.ts` 的 `requestPolicyApproval` |
| 界面进程反复崩溃提示 | `packages/desktop/src/main/index.ts` 的 `showMessageBox` |
| 退出出错提示 | `index.ts` 的 `showErrorBox` |
| 选背景图 | `packages/desktop/src/main/background.ts` 的 `pickBackgroundImage` |
| 选下载目录、选文件/目录、选项目目录、另存为 | `packages/desktop/src/main/ipc/app.ts`（`pickDownloadDir`、`pickPath`、`pickDirectory`、`showSaveDialog`、`saveFileDialog`） |
| 渲染端 `window.confirm` 确认框（删除文件/标签、技能仓库、安装包、重启技能、安装更新） | `renderer/src/components/ui/file-menu.ts`、`workbench/SkillsConnectionsView.tsx`、`workbench/DronePackageRow.tsx`、`lib/restart-research-skills.ts`、`lib/install-update-app.ts` |

## 不用 Electron 窗口时

也可以只起渲染端，再用浏览器打开 dev URL。没有 preload，需要自己给一个 `window.pi` 替身；T709 用的是本地脚本 `.local/T709/serve-renderer.mjs`，不入库，并用 `playwright-cli` 验证。
