# 历史坑点归档 05（按时期分卷 #2）

> 返回主索引：[../PITFALLS.md](../PITFALLS.md)

## `npm run typecheck` 停在第一个出错的包（2026-10-09）

根脚本是 `npm run typecheck --workspaces && npm run check:pi`，第一个失败的 workspace 会让后面的包和 `check:pi` 全部不执行。backend 有一个报错时，desktop 里的类型错误一直没人看到。修完一个包的报错后要重新跑完整的 `npm run typecheck`，直到退出码为 0，不要只看上一次的输出。

## WebDAV 首个请求不能带 Basic（2026-10-09）

默认地址是 HTTP。首个请求若直接带 `Authorization: Basic …`，只支持 Digest 的服务端也会收到可还原的密码。传输层现在首个请求不带凭据，由 401 的 `WWW-Authenticate` 决定用 Digest 还是 Basic；改认证逻辑时保留这个顺序，并保持 `webdav.test.ts` 里“只有服务端要求才发送 Basic”的测试。

## 2026-10-12：路线摘要与临时目录测试

路线摘要的 `findIndex` 在全部节点已处理时返回 -1，应选择末节点而非回到第一步；路线节点状态仅是路由快照，不等于实际任务执行已完成。流程 `textPair` 的英文默认值是中文，新增固定文案必须显式填写英文。权限元数据测试不能假定 checkout 不在 `/tmp`；该测试只对自身 fixture 注入非临时区分类，其余临时区行为仍由真实分类测试覆盖。

## 2026-10-20：Pi 包更新回执不等于版本替换

`pi update npm:<name>` 可以返回成功，但在 Pi 1.1.0 的独立 HOME 中，managed package 目录仍可能保留旧 `package.json` 版本。市场验收必须同时读取安装目录版本；Drone `PackageService` 检测到版本未变时会用 unpinned source 重装，再把真实版本写入生命周期回执。若宿主领域源码改变，先运行 `npm run build:extensions -- --force`，再运行 `npm run check:extensions`，否则生成扩展的依赖时间戳会让检查失败。

## 研究包迁移：空 claims 与会话回执

自包含打包不等于保留证据语义。简化的内存 research_loop 曾允许空 claim_bindings 后 finalize；必须保留归档、读取回执与结构化 claim 的完整状态机。用真正的 SDK 会话验证空引用拒绝，并同时测共享扩展闭包、独立 event bus、相同 cwd/toolCallId 和单会话 shutdown。Pi SDK 的身份来自 sessionManager.getSessionId()；不得用 cwd 代替有效会话身份或把账本放到 process 全局。迁移后的源码位置检查应核对公开 /host 边界，而不是仍要求已删除的宿主实现路径。

安装包启动验收不能只用 `#root.childElementCount`：开屏 DOM 也会令它为真。等待 `#splash` 消失且 workbench-nav 可见后再截图，才能证明用户实际看到工作台；IPC 可用与完整研究交互验收仍需分别记录。

## 进程沙箱：连接失败不等于权限拒绝

`fetch("http://127.0.0.1:9")` 的 bad-port 错误不能证明禁网。使用父进程已验证可达的 HTTP 服务，断言子进程 `ERR_ACCESS_DENIED` 且服务端没有新增请求。Node 22/24 permission model 没有网络控制；正式 Electron 内置 Node 24 时必须拒绝加载沙箱。支持网络权限的运行时使用 `--permission`；`--allow-net` 为全网布尔授权，不能把 hostname 参数当域名白名单。Electron worker 必须设置 `ELECTRON_RUN_AS_NODE=1`。

## Zotero 临时条目验收：标题规范化与清理

Zotero Connector 会规范化英文标题大小写（本轮 `NOT A PUBLICATION` 被保存为 `NOT a PUBLICATION`）。临时条目身份应由唯一标记、DOI、标签和忽略大小写的完整标题共同核对；不能因逐字标题断言失败而误报未写入。清理必须只针对已确认的测试条目，带版本前置条件删除，再核对 key 404 和标记搜索为空。SDK 会话使用 `session.dispose()`；Pi 1.1.0 的 `ModelRuntime` 无 `dispose()`，验收驱动器不能调用不存在的方法掩盖原始错误。

### 分类关键词不能覆盖笔记的显式类型

`Library/Methods/mapping-tools.md` 曾因完整路径先匹配 tool 被算作软件。插件 worker 计数与最近分组应共享显式 type → 分类目录 → 无类型文件名的优先级；前端最近标签直接消费已有分组，不能再次按路径猜测。真实 worker 的关闭/重开回归与正式包旧索引验收同时覆盖此问题。

## 原生 Pi 任务产物回读不能依赖 Desktop 权限监听器

症状：已批准 task_plan、研究候选笔记也成功保存，但 task_reconcile 返回 file-unavailable，任务保持 partial。公开 pi-core 0.1.8 只有 Desktop 注册 drone:task-read-check 监听器，原生 Pi 没有接管者。

修复：core 0.1.9 候选增加所属会话的读取适配，每次核对当前 task.readRoots、session、cwd 和根目录真实路径；不跨会话缓存授权，Desktop 公告权限运行时时让原引擎接管。候选 SDK 回归同时覆盖拒绝、无 UI、撤权、独立 event bus 和读到一半切换上下文。

边界：`.pi/research-notes` 是内部候选资料，按现有私有路径规则不能作为普通交付文件的验收目标。完整工作流需通过实际 write 工具交付普通工作区文件，再由宿主读回；不能为了完成状态放宽私有路径规则。loader 成功或 reconcile 返回非错误并不意味着里程碑 completed。

### 外置 UI 样式不能只加选择器前缀

知识 UI 外迁后的正式安装包暴露了两类 CSS 污染：`@theme` 中同名自引用变量会遮蔽宿主继承的颜色；`@property --tw-*` 注册与 cascade layer 属于全局，给普通选择器加前缀无法隔离。插件需只引用宿主语义 token，并给生成的 Tailwind 属性与 layer 使用专属名称。回归应比较启用前、启用后、移除后的宿主 computed style，同时覆盖浅色/深色；只有组件 DOM 渲染通过不能证明样式隔离。插件侧复现与检查位于 `desktop-ui-pack/scripts/check-styles.mjs`。

## 2026-10-26：非聊天页面资源链接与聚合包 PDF 原生依赖

知识笔记复用 Markdown，点击链接会更新 resourcePreview；只在聊天分支挂载 ContextPanel 时，知识页面没有读者可显示。App 现在为非聊天视图挂载 PageResourcePreview，复用 ResourceSidebar；回归检查关闭、返回及聊天不重复展示。

聚合研究包只遍历 dependencies 时会漏掉 pdfjs 的 optionalDependencies，工作区提升的 Canvas 依赖掩盖干净安装问题。suite 顶层声明可选 Canvas，由消费者安装平台原生二进制；test:pdf 必须只安装 suite 和 SDK，并捕获 stdout/stderr、真实读取和渲染。源码加载或文本提取成功不能推导 GUI 已通过。

PDF Canvas 设置 max-width 时不可同时固定 CSS height；否则窄侧栏只压缩宽度。保留像素 width/height，CSS height 用 auto，让浏览器按固有比例缩放。

## 2026-10-26：插件关闭回执与 Node 读权限

锁定 Pi 1.1.0 的 `AgentSession.dispose()` 不发送 `session_shutdown`（1.7.0 复核仍不发送）。SessionEngine 必须先启动扩展关闭通知，同时启动 SDK abort，等待两者结束后才 dispose：关闭 hook 可能等待工具收到 AbortSignal，工具也可能等待关闭 hook 释放 UI 请求，串行等待任一方都会互等。即使某一步失败，也要完成其他清理并聚合错误；官方 ExtensionRunner 会把 hook 异常转为 onError，需在关闭期间订阅 session_shutdown 错误，不能仅检查 emit() 是否拒绝。会话关闭和应用退出都要等待整条链路；并发关闭共用同一次销毁。`packages/backend/test/session-shutdown-sdk.test.mjs` 用真实 SDK 工具回归两种依赖方向；worker 回收还须核对真实 PID，不能以 dispose 被调用替代退出回执。

Node permission 的目录读取授权会跟随包内数据符号链接。只校验入口 realpath 不够：新的 desktopRuntime 在启动前检查整个包的链接目标，拒绝包外链接。该检查仍依赖启动期间安装目录不被其他宿主流程改写；完整包不可变快照/安装代次属于 P6，不能将预扫描描述为解决任意并发文件替换。

UI 授权等待、配置落盘和进程清理都是异步阶段。停用/关闭先撤销调用资格，安装/配置变更维持转换屏障；替换实例要等待旧清理回执，不能因旧 token 已删就越过在途清理。失败仍向上报错并刷新真实存留配置；一个插件拒绝加载不能阻断其他插件。

## 2026-10-26：原生工具注册成功但生产能力筛选隐藏工具

P2 的打包知识 runtime 在实际 SDK 直接调度时通过，但正式 DMG 聊天的模型工具清单缺少两项知识工具。独立进程 native 注册只传 name/label/description/parameters，丢失了插件声明的 `drone` 元数据；生产 `CapabilityRuntime` 将未分类工具视为 external，知识能力激活时不会曝光它们。通用进程协议必须保留可选 JSON 元数据，让现有 `ToolManifest` 边界解析分类，不能靠硬编码工具名或关闭 lazy capabilities 修复。

artifact 回归现在同时启用真实 SDK、生产 CapabilityRuntime 与只读会话：断言知识分类工具实际进入 active tools，并令控制工具即使自报 `drone.readOnly=true`、仍因未知/write toolEffects 被 broker 拒绝。分类是曝光信息，不是文件或副作用授权。真实安装包仍必须在重建后复验。
# 受管工具可见不等于任务守卫允许执行

原生工具的 `drone` 分类元数据进入模型清单后，旧 task guard 仍只查领域 runtime 的工具登记表，可能把实际只读工具误判为需要 task_plan。守卫应读取当前真实 SDK 会话的官方 `ToolInfo.annotations.readOnlyHint`；受管 native 由 toolEffects 投影此值，unknown/write 明确覆盖为 false，不能被同名旧元数据或另一个会话污染。此提示只用于任务编排，实际能力授权仍经过 broker。回归需加载真实任务守卫并检查 toolResult.isError，不能只数工具卡或模型请求。

应用开始异步退出后，macOS `activate` 仍可能到达；如果再次创建窗口，会恢复已清理后端上的会话并出现空白/失效页面。退出、失败和已完成状态都必须禁止新建窗口，失败保留错误并允许明确重试退出。日志中的 `backend disposed` 仅指 session service，不能代替整个 Desktop cleanup、will-quit 和实际进程退出证据。
