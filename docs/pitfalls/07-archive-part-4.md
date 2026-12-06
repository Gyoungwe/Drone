# 历史坑点归档 07（按时期分卷 #4）

> 返回主索引：[../PITFALLS.md](../PITFALLS.md)

## 2026-10-28 · SDK append 失败后的内存 phantom 与 reload

Pi 1.1.0 的 SessionManager 先把 append entry 加入内存，再写磁盘；Pi 1.7.0 写盘失败会把该条目从内存回滚（leaf 回到上一条），但 EISDIR 后 reload 仍复用这个 manager，下面的围栏照旧需要。不要从 reload 成功推断数据已保存，也不要继续 sendMessage 以 phantom leaf 为 parent 延长磁盘链。TaskApplication 必须 fail closed、保留最后 committed 诊断，真正从磁盘重开后验证；禁止 poke SDK 私有数组做假 rollback。extension 的 events.on 监听会在 invalidate 被解除，不能靠 bus listener 伪装跨 reload 持久状态。实际双入口反证和 S2 剩余边界见`pluginization/native-plugin-task-session-actor-evidence.md`（历史证据已归档清理）。

### 已安装 UI 构建产物不能写回其原生来源树

同包原生与 UI 共用完整包树 hash。把 esbuild 的 `dist/index.js` 写回已安装 UI 目录，会让宿主自己改变正在使用的原生来源，之前在 readCode 后重算 hash 的做法也不能建立稳定的代次。安装包 UI 现在按已验证 hash 编译到宿主 `ui-plugin-builds` 缓存；用户本地 UI 目录继续使用原目录 dist。回归比较编译前后完整树 hash、native/UI 描述对象身份与重新扫描后的 built 状态；这不授予新的文件权限，也不替代包级停用/卸载。

### 失败的 native abort 与清理必须保留停止屏障

停止流程并行等待真实 SDK abort 和 runtime 清理；`allSettled` 返回不等于关闭成功。必须先检查每项结果，再删除 stopping 记录。UI-only 配置变化也要等待之前失败的 UI 停止记录，不能只扫描仍然存活的 binding 后报告配置成功。原有重激活回归与新增 UI 配置回归均先实际失败；最小修复后 103 项 Desktop/IPC/preload/UI 联合通过。后继真实 SDK 会话在实际 abort 完成后注入回执失败，确认领域进程已退出；原屏障仍允许同包 UI alias 重绑。`stopping` 现在记录实际 source 身份和失败状态，`bind` 通过原失败停止 receipt 阻止同 `source.pluginId` 的所有 alias 重开，同时保持既有外层错误语义。实际 SDK 10/10、Desktop bridge/host 48/48 与 backend typecheck 通过；这项故障注入不代表完整 required-source publication 已验收。

## 2026-10-28 · 原生 input 的空字符串不等于取消

Pi 1.1.0 的 input 在 Enter 时提交原字符串，空串和两侧空格都是合法回答；取消才是 undefined。Desktop 的 trim() || undefined 与必填 text 曾改变 SDK 语义。普通输入必须保留原值，领域路径等解释由调用方处理；AskDialog 的可选 text 应明确提交空 customText，能力结果 schema 不得用 minLength:1 把合法空输入拒绝。真实 SDK、受限 worker 与表单点击证据见`pluginization/native-plugin-session-questions-evidence.md`（历史证据已归档清理）。

### 相同包内容不证明安装位置仍指向同一个来源

外层安装目录被换成指向字节完全相同副本的 symlink 时，仅重新计算 packageRoot 的完整树 hash 仍可能相同。运行时现在同时复验安装位置的 canonical root 与已声明 native 路径的真实入口；原生和 UI alias 都失效。声明入口消失后，本应用内重新扫描保留旧描述为 unavailable，供实际 selected-path 失败诊断使用，绝不从该记录激活代码；跨重启 required 期望和首次 loader 失败仍在后继接线。66 项发现/来源/聚合/UI 检查通过，正式安装包另验。

T555：不要在每个原生钩子上重读并哈希整个包树。管理器只在逐路径元数据与符号链接的真实目标均未变时复用 SHA-256；纳秒级 `ctime` 能检测大小不变、`mtime` 被恢复的普通写入，目录元数据能检测新增或移除。失效后仍哈希完整包树（含嵌套依赖），安装位置和已声明原生入口照常复验。不要用 TTL、仅看根目录 `mtime` 或异步 watcher 代替同步校验。

### 模型评审必须先验证同意，再消耗预览令牌

`pi-knowledge@0.3.0` 候选的公开评审 wrapper 曾在确认 acknowledged/autoApply 前消耗单次 preview，用户未同意就重试会收到 expired。canonical owner 内校验不能补救 wrapper 的提前副作用。先拒绝缺失的同意，再消费令牌；公开异步 API 保持 Promise rejection，不能让 forged/reused token 同步异常逃出调用方。原宿主 25 项令牌/拒绝/重用断言全部保留，最小修复已进入本批候选，最终整轮门禁另见回执。

### 纯清单测试不应加载 Electron 二进制

`filterContributions` 是纯 JSON 过滤；从 manager 导入会间接加载 Electron，在官方二进制下载失败时让纯数据测试提前退出。函数已原样提取到 `manifest-contributions.ts`，manager 与测试共用。纯测试通过不证明正式宿主可启动，Electron 安装与打包仍需独立检查。

## 2026-10-28：空 interception 不证明会话没有 required publisher

实际 SDK 可能在 import interception 之前跳过不存在的入口，catalog 也包含未被此会话选择的包。发布策略必须消费本会话实际有效选择与 loader 错误来源的完整宿主回执；空 interception 或全 catalog 均不能替代。`NativeSessionDelivery` 只在 host-only `confirmSelection` 后允许 ordinary，实际 run 起点锁定 required attachment/source，关闭/哈希变化不能释放已参与 guard 的运行。当前真实 SDK 切片 6 项、连同 fence/command 共 30 项通过；生产全来源确认和正式安装包仍未验收。

### SDK 忽略不存在的路径时，空 interception 不能证明没有发布策略

锁定 Pi 1.1.0 的资源解析会先忽略不存在的 settings/package entry，扩展导入拦截因此看不到失败来源。宿主专用 `hostExtensionSelection` 在实际 reload 开始即失效旧回执，完成时交付本次启用路径；仅该观察者存在时保留缺失 literal/glob/package 为不可解析选择。SDK 的资源排除规则仍生效，不从全安装目录推断本会话已选择什么。无观察者对照保持原 SDK 行为。未知来源在执行代码前拒绝，实际 SDK run 无法公开或持久化未验证正文；只明确排除后的后继 run 可恢复普通聊天。来源分类只在文件/清单读取边界捕获失败并记录关闭结果，内部逻辑错误继续抛出。真实 SDK 29 项与实际文件来源 52 项通过；整包动态启停、完整领域 consumer 和正式安装包继续验收。

## Node 内置 SQLite 与普通插件 worker

不要把 Node 的 FS permission 当作所有内置模块的文件访问隔离。普通 domain worker 通过官方 `--no-experimental-sqlite` 关闭该入口；实际 factory/worker 测试只验证 import 被拒绝。SQLite index resource 的兼容与更强隔离仍需独立验证，不能继承普通 worker 的通过结论。详见 `pluginization/node-sqlite-worker-defense.md`（历史证据已归档清理）。

## 插件调用的 guest 超时不应计算宿主等待

保留 15 秒 guest 执行预算时，要在真实 parent 的 host capability 审批/执行/清理期间暂停，仅按剩余预算恢复。不能重置全额预算，也不能暂停同进程其他会话的计时；resource disposal 必须关联自己的内部 parent invocation。实际 worker/fake-clock 回归见 `pluginization/native-plugin-execution-capability-candidate.md`（历史证据已归档清理）。

- required 交付不能在 event slim 后靠 JSON proof 恢复权限：先用实际 SDK 对象与已裁决来源投影，再交给 trace/UI。历史别名只来自 SDK 当前分支的真实 identity，copy/hash 不授 live proof。
- SDK JSONL 原方法同步，不能在其中偷偷返回 Promise；required 导出走独立 async host 入口。异步投影完成后必须在 write 前复查实际 source/leaf/idle/dispose，Map 缺少真实 assistant entry 关联时明确失败，不能输出 raw。

## 权限门控之后的 tool_call 参数改写

SDK 把同一个参数对象依次交给每个 `tool_call` 处理器，然后原样交给 `execute`；处理器按扩展加载顺序运行（先路径扩展，再内联扩展）。门控只是链中一环，排在它后面的扩展（含原生 guest 经桥接就地写回的 `input`）可以把已批准的写入改到项目外，直接调用和 `ctx.executeTool` 嵌套调用都一样。`makePermissionGateExtensions` 因此返回 `gate` 与 `finalCheck` 两个扩展：门控记录放行的参数对象及当时求值的文本，`finalCheck` 必须是会话最后一个扩展（`trust-loader` 用 `placeFinalPermissionCheckLast` 排序，子代理直接放在末尾），参数求值文本变化时对实际执行的参数重跑同一求值，门控没评估过的调用一律拒绝。只改写 `event.input` 引用（而非就地修改）不会影响执行，也不在门控的保护对象之内。回归见 `packages/backend/test/permission-final-args-sdk.test.mjs`。

`desktopLoaderOptions` 返回的 `extensionFactories`（沙箱代理）曾因对象展开顺序覆盖整个内置扩展列表、连同权限门控一起丢掉；现在由 `trust-loader` 合并进列表。

## native 会话创建时没有 live caller

`createNativeSession` 与扩展注册发生在宿主 `bindSession` 之前，此时 broker 没有 live caller，任何能力调用（例如读本包绑定）都会以 `Plugin capability has no live caller` 失败，扩展整体加载失败、工具消失，最终交付被关闭。依赖插件状态的决定（如知识包的子会话 `subagentPolicy`）要放到工具执行或 hook 里，用当时 host 提供的 caller 读取。另：只读会话（包括子代理子会话）里，未声明 effect 的 hook、工具与 `projection.finalize` 默认按 write 处理并被 broker 拒绝；确实只读的路径要显式声明 `read`，而 `required` 交付投影的 finalize 被拒绝会让该会话每条答案都显示 `Final delivery unavailable`。未信任项目的会话 broker 拒绝一切插件操作，不要往其中加载插件。

## 检查脚本经符号链接运行时静默通过（2026-11-06 记录）

Node 会解析主模块的符号链接并对 `import.meta.url` 做百分号编码，`process.argv[1]` 却保持原样。因此脚本用 `import.meta.url === \`file://${process.argv[1]}\`` 或 `resolve(process.argv[1]) === fileURLToPath(import.meta.url)` 判断是否被直接运行时，经符号链接（如 macOS 的 `/tmp`）的绝对路径调用会判为“不是主模块”：什么都不做并退出 0，看起来就是检查通过。`file://` 写法在路径含空格或中文时、以及在 Windows 上也同样不成立。脚本统一使用 `scripts/is-main-module.mjs` 的 `isMainModule(import.meta.url)`，`scripts/is-main-module.test.mjs` 会拦下新的手写比较。
