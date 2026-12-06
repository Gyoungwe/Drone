# 历史坑点归档 03：构建打包、Compute B3 与工程纪律

> 返回主索引：[../PITFALLS.md](../PITFALLS.md)

## 六、Compute B3：本地 seam 不等于真实集群

`@drone/compute` 的 WorkflowSpec 编译、Nextflow `-preview` argv、direct/Slurm
executor 选择、固定 runner 协议、MultiQC 阈值和远程 provenance 都可以在本地
用 fake runner 验证。它们不会证明目标主机已经安装 Nextflow、容器镜像已经缓存、
Slurm 命令可用，或样本结果具有科学有效性。内置 nf-core/rnaseq test-profile
使用的是 preview fixture；其 `test-profile-pinned` revision 和 unresolved
container digest 会被 B3 authorization/scheduler gate 拒绝，不能作为真实提交。
真实 smoke 必须在一次授权合同内由宿主 transport 执行，并保留流程 revision、容器 digest、scheduler job id
和回收产物校验；MultiQC 通过也仍保持 `reviewed=false` 与
`scientificallyVerified=false`。

### 0.4.6 全 app 冻结事故（2026-08-23）

glm-5.3 流式输出病态空白 thinking（纯 `\n    ` 洪流永不终止），pi SDK 每条 `message_update` delta 都携带全量累积快照（`partial`+`message` 两份）→ trace 落盘平方放大，**3 分钟写 12.7GB**；巨型事件再经 IPC 无上限转发 renderer → 堆爆 unresponsive。

修复三层全在 `session-service.ts`（`services/session-events.ts`，原 `pi-backend.ts`）的 `emitEvent` 单点：

1. `session/event-slim.ts` 剥快照（下游只吃 delta 白名单，终态靠 `message_start/end` 全量）
2. `session/stream-guard.ts` 熔断（连续空白 >8KB / 单消息 >2MB → abort+丢弃后续）
3. `session/trace.ts` 加固（巨事件截断标记、join 失败丢批不重试、flush 后按字节轮转、缓冲兑底）

**教训**：任何转发模型流式事件的中间层，都必须先瘦身再分发。诊断现场在正式版 `~/Library/Application Support/@drone/desktop/logs/` + `~/.pi/agent/sessions/*/traces/`。

### 0.5.0 流式期间反复白屏（2026-08-24，React #185）

`StreamingMarquee.tsx` 的无依赖 `useLayoutEffect(() => measure())` + ResizeObserver 双测量通道自成反馈环（measure→setMetrics→重渲染→再 measure，仅靠测量值相等守卫刹车），文本增长跨过溢出 class 翻转边界时 RO 回调与 effect 交错 → 守卫失效 → 无限更新 #185 → 整树卸载白屏。概率性触发，0.4.6 引入、当天 4 次。

修复：effect 加 `[text]` 依赖；防御：`AppErrorBoundary` 接线进 `main.tsx`（渲染期异常落到可恢复错误页而非白屏）。

**注意 #185 有两个不同成因**：本条是 effect 自激，zustand selector 不稳定是另一条（见下）。

**诊断手法可复用**：正式版症状在 `logs/main-*.log` 搜 `error #185`；dev 复现 = 把 trace 事件序列直接注入 renderer（`useTranscriptStore.getState().applyEvent`，详见 `scripts/repro-full.mjs` + `docs/INDEX.md`），比猜快得多。

## 三、构建 · 打包 · 环境

### 门禁输出阶梯会缓存：「same as last run」不是重跑（2026-11-26）

Jev 的输出阶梯会缓存检查命令的结果。`npm run lint` 连续多次输出
`✓ exit 0 · 274 lines · chunk 3b5356d9 · **same as last run**` 时，那**不是**真实重跑——是缓存命中。真实情况可能是 lint 早已失败（formatter error、函数超长），而缓存让每次都显示 exit 0。

**判据**：看到 `same as last run` 就不要采信它的 exit code。用 `JEV_RAW=1 <命令>` 取原始输出与真实退出码，或直接调底层命令（如 `npx biome check .`）确认。

配套的第二条：**biome 的 lint 诊断默认是 info / warning 级，exit code 由 error 级决定**。排查时先看 severity 分布（`--reporter=json`），别把满屏的 info/warning 当成失败原因——那些在 base 上同样存在、同样不是失败。

（实例：T526 里 `npm run lint` 长期显示 exit 0，实际是 `ChatCodeBlock.tsx` 的 formatter error + `complexity/noExcessiveLinesPerFunction` 超 60 行，被 `scripts/check-lint-baseline.mjs` 拦下。）

### preload 必须是 CJS

sandbox 下渲染进程不加载 electron-vite 默认的 ESM 产物。config 强制 `format: "cjs", entryFileNames: "index.cjs"`；`main/window.ts` 加载 `../preload/index.cjs`。

### `externalizeDepsPlugin` 会把 workspace 依赖也外部化

main config 用 `exclude: ["@drone/backend", "@drone/shared"]` 并 alias 到源码；pi SDK 保持 external。

### Node >= 22.19。npm 11 默认阻止 Electron postinstall（需 `npm approve-scripts electron`）

二进制下载走 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`。

### 打包两个坑

pi SDK 必须声明进 `packages/desktop/package.json` dependencies（electron-builder 只从 desktop 依赖树收集）；electron 必须钉精确版本。发版/CI 细节全在 `.local/docs/release.md`（本地文档，不入库）。

### optional peer 只约束运行期，不约束构建期（2026-11-26）

`markstream-react@0.0.55` 把 `stream-monaco` 声明为 **optional peer**，并对它做**动态 `import()`**（运行期失败就回退 null）。但 vite/rollup 打包时只看「`node_modules` 里存在这个包吗」——存在就把整棵依赖树拉进产物：`stream-monaco` 的 chunk **静态** import `monaco-editor/esm/vs/editor/editor.api`，于是 monaco-editor 的 ~19.7 MB worker + 编辑器内核全部进了 `out/renderer/assets`，哪怕运行期永远走不到那条路径。

判定一个包是否真进了产物，不能看 `package.json`，要看产物目录的大文件清单：

```
find out/renderer/assets -type f -exec stat -f %z {} + | sort -rn | head -20
```

对策是**构建期替身**：`electron.vite.config.ts` 的 renderer `resolve.alias` 把 `stream-monaco` 指向 `src/renderer/src/vendor/stream-monaco-stub.ts`（只导出空 `preloadMonacoWorkers`）。语义上等价于「该可选依赖缺失」——正是 markstream 自己 `try/catch` 已处理的状态。实测 renderer 产物 59,895,776 → 24,498,752 字节（-59.1%），产物内 monaco 资产清零。

## 五、工程纪律

### 绝不打印/提交 API key

`models.json` 用环境变量引用（`$AI_OPS_API_KEY`），key 由用户自持。

### 已开源：github.com/Jaxton07/drone

git remote 走 SSH（本机直连 github.com:443 不通）。`main` 有分支保护（PR + CI `check` 必过 + squash merge），Release 由 tag 触发（`.github/workflows/release.yml`）。

### ssh2 可选原生模块不能打进主进程 bundle（2026-10-03）

新增 ssh2 后，electron-vite 会顺带把 `cpu-features`/`sshcrypto` 的 `.node` 文件复制进 `out/main/chunks`。这些文件是在运行构建的 Node ABI 下生成的，electron-builder 随后重编译依赖树时不会替换已经打进 bundle 的副本，因此 `.app` 在载入主模块时会报 `NODE_MODULE_VERSION` 不匹配，窗口和 CDP 端口都不会出现。`electron.vite.config.ts` 必须把 `ssh2` 保持为 external，让打包阶段按 Electron ABI 和目标架构准备依赖；用实际 `.app` 的隔离首次启动冒烟验证，不能只看 `npm run build` 成功。

### 交互式 HTML 预览不能用 srcdoc / blob（2026-10-06）

`<iframe srcdoc>` 和 renderer 创建的 `blob:` 文档会继承宿主页面的 CSP（`script-src 'self' blob:`），图表 HTML 里的内联脚本因此全部被拦，用户以为「交互模式坏了」。可运行脚本的预览必须走独立的自定义协议 `drone-html://<token>/…`：响应头自带严格 CSP（允许内联脚本，`connect-src 'none'` 禁网），iframe 用 `sandbox="allow-scripts"` 且**不加** `allow-same-origin`；宿主 `index.html` 的 `frame-src` 只放行 `'self' drone-html:`，脚本即使把自身 iframe 导航到外网地址也会被宿主 CSP 拦下，不能借此外传数据。
