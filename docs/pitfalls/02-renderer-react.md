# 历史坑点归档 02：Renderer / React

> 返回主索引：[../PITFALLS.md](../PITFALLS.md)

## 四、Renderer / React

### Zustand selector 必须返回稳定引用（模块级 `EMPTY_ENTRY`）

内联 `?? []` 新数组会触发 React error #185 无限渲染（与 0.5.0 事故的 effect 自激是两个不同成因，症状相同）。

### CDP 冒烟往 store 注入状态必须用完整对象形状（2026-08-29）

`cdp-eval` 里 `useSessionsStore.setState({ sessions: [ { sessionId: 'x' } ] })` 这类缺字段注入会炸渲染组件（如 `TabPill` 读 `session.name.split` → TypeError，错误边界兜住但 UI 白屏重挂）。安全手法：**不碰 sessions 列表**，只对 transcript `bySession` 做函数式合并注入完整 SessionEntry 形状（各字段齐备），测完删 key；或先存原 entry 引用、最后还原。同理不要整体覆盖 `bySession`（会抹掉真实会话，App 重载时连锁出错）。

### CDP 小区域 clip 截图偶发连续 blank，全窗截图正常（2026-09-06，permission-mode 手测）

症状：`Page.captureScreenshot` 带 `clip`（如 composer 底栏 560×95 的小区域）时偶发 4 次重试全 blank；同帧全窗无 clip 截图正常。与 AGENTS.md 已记的「偶发整帧空白」同类合成器瞬时状态，但**小 clip 更易触发且重试也救不回**。对策：能用全窗截图就全窗（事后裁）；必须要小区域时改用 DOM 计算样式断言（`getComputedStyle` 颜色/位置）代替像素级验证，别在重试上耗时。

### markstream fade 的临时合成层 = 整个 Markdown 区域随流闪烁（2026-09-05 初修，2026-09-08 根治）

症状：流式输出时正文随 token/commit 节奏整块闪一下；慢模型频率低，快模型频率高。库机制：`fade=true` 时每次可见文本 commit 都把新增量包进 `span.text-node-stream-delta`，跑 `opacity:0→1` 动画并带 `will-change:opacity`；动画结束后再沉淀进普通文本。除了尾部直接变淡，高频创建/销毁临时合成层还会让同一文本排版区域的合成/抗锯齿观感一起跳，看起来像整个 Markdown 被重绘。

2026-09-05 初修把 `--stream-update-fade-duration` 压到 8ms，只缩短了动画，没有消除临时 span 与合成层切换，仍会按模型输出频率闪。2026-09-08 根治：桌面和 LAN 的 `Markdown` 都从组件 API 传 `fade={false}`，保留 `smoothStreaming` 的 pacing。注意这与 CSS `animation:none` 不同：`fade=false` 会让库直接走稳定文本 span 分支，不创建 fading span，也不依赖 `animationend` 沉淀。

已排除的候选（实证手法可复用）：组件 remount / 整树重渲 / 块级 fade-node 重播 / controller.reset 重播（reset 是即时全亮）。给 store 注入合成 `text_delta`，页面侧用 MutationObserver + 节点身份采样 + `animationstart` 监听验证：`.markdown-body` / `.markstream-react` 身份不变，而开启 fade 时每个 smooth commit 都启动 `markstream-react-text-node-stream-update-fade-*`。次级因素：代码块 fence 打开后先渲纯文本 fallback 再换 Monaco（空闲时约 32ms，主线程忙时更长）。

### 代码块顶部不可选 + 标点橙框（2026-09-08）

两个独立原因。顶部不可选：为保留复制按钮而把 `.code-block-header` 绝对定位到代码块顶部，header 实际高 38px，恰好覆盖 18px 行高的前两行；`:hover/:focus-within` 曾把整条 header 设为 `pointer-events:auto`，透明区域也会截获拖选。修复为 header 始终 `pointer-events:none`，仅 `.code-action-btn` 恢复 `pointer-events:auto`。

标点橙框：Monaco 默认 `unicodeHighlight` 会给全角标点、不可见字符和易混淆字符生成 `.unicode-highlight` 描边，模型输出中混入这类字符时看起来像随机残留框选。只读展示没有可执行的修复动作，桌面与 LAN 的 `Markdown.tsx` 都通过 `monacoOptions` 关闭三类 Unicode 高亮，并一并关闭同词、符号 occurrence 和括号匹配 decoration；真实拖选高亮保留。诊断时用 `elementFromPoint` 检查顶部文本命中、`.view-overlays .selected-text` 检查 Monaco 内部选区；不要用 `window.getSelection()` 判断，Monaco 选区不走浏览器 Selection API。

> 2026-11-26 更新：Monaco 已整体下线（见「optional peer 只约束运行期，不约束构建期」）。标点橙框的成因随 Monaco 一并消失，不再需要 `monacoOptions`；`.code-block-header` 仍保留 `pointer-events:none` + 仅 `.code-action-btn` 恢复 `pointer-events:auto` 的规则（复制按钮改由 `chat/ChatCodeBlock.tsx` 渲染，是 header 的**直接 button 子元素**——再包一层 `div` 就会被「藏掉库的语言胶囊」那条 `> div:first-child{display:none}` 规则一起藏掉）。

### 流式代码块每次追加都整段重高亮 = O(n²)（2026-11-26）

症状：Shiki 版本的聊天代码块在流式期间 renderer 私有内存冲到 ~194 MB（settle 后回落，看起来像泄漏，实为 GC 延迟的垃圾）。

原因：未闭合的围栏每来一个 token，代码段就整体变长一次；若每次变化都重新分词，n 次追加 × O(n) 分词成本 = **O(n²)** 次 token 分配。250 行的块流式期间能堆出几百 MB 临时垃圾。

修复：利用解析器的**未闭合标记**——`stream-markdown-parser@1.1.4` 给未闭合围栏的 `code_block` 节点打 `loading: true`。`chat/ChatCodeBlock.tsx` 据此判断「还在流式」：流式期间先渲染等宽纯文本，内容稳定 200 ms 后只高亮一次；围栏闭合（`loading` 变 false）时立即高亮。

要点：**首帧必须立即出内容**（历史消息不能白闪），只有「后续变化」才去抖。回归测试断言：未闭合围栏连续追加 5 次期间 `highlightCode` 一次都不被调用，内容稳定后恰好被调用 1 次。

（`stream-markdown@0.0.16` 有官方的 `createShikiStreamCachedRenderer` 能复用增量语法状态，但把它加进 `package.json` 就是新增直接依赖，违反「零新依赖」红线，故自行实现去抖。）

### dnd-kit：`onDragStart` 里 `active.rect.current.initial` 恒为 null（2026-09-05）

`activeRects` 是个 ref，初始 `{initial:null, translated:null}`，**在 onDragStart 分发之后的 effect 里才填充**——事件回调里读到的永远是 null。要拖拽起始尺寸：给可拖节点加 `data-tab-id` 之类的锚点，回调里 `querySelector` 实测（SessionTabBar ghost 宽度就是这么做的）。

### UI 文案走 `useT()` + `zh`/`en` 字典（`renderer/src/i18n/`）

新增字符串两个都要加。

### store 级 `error` 字段永不清理 + 裸字符串渲染 = 报错跨会话残留（2026-09-12 修复）

症状：新会话空态页 Logo 下方永远悬着一条红色报错（如 `Error invoking remote method 'session:setModel': ...`），切会话/新建会话都不消失。根因：`useSessionsStore` 曾有全局 `error` 字段，7 处 catch 写入却无处重置，唯一渲染点是 EmptyState 里一段裸 `<p>`（统一报错系统建立前的遗留）。教训：**会话动作类失败（建/开/分叉/撤回/切模型）是 UI 动作反馈，走 toast（非阻塞自动消失），不进 store 长期态**；乐观更新失败按 `setSessionPermissionMode` 范式回滚。已删字段改 `pushToast` + 乐观回滚；`errText` 顺带剥 Electron IPC 包装前缀（`Error invoking remote method 'x': Error: `）保证 toast detail 可读。后续任何新 catch 不要再往 store 塞裸错误字符串。

### 宿主契约参数校验失败是 resolve 错误信封，不是 reject（2026-10-06）

症状：设置 › Zotero › 网页 API 填 21 位群组 ID（schema `maxLength: 20`）点保存，界面显示「已保存」，上方仍是「未配置」。根因：`main/ipc/bind-contract.ts` 在 `Check(method.args, args)` 失败时**返回** `{ code: "invalid_arguments", titleKey, detail, ... }`，preload `exposeContract` 原样透传，`await window.pi.x()` 不会进 catch；调用方把任何返回值当成功。修复点：先在 `ZoteroWebApiSection` 用 `isZoteroWebApiStatus` 校验返回形状；随后统一在 preload `exposeContract` 里把 `invalid_arguments` / `invalid_result` 信封转成 reject（`HostApiValidationFailure`，消息为信封 detail），所有经契约的 `window.pi.*` 调用失败都会进 catch。教训：IPC 层的「失败」必须是 reject，不能是 resolve 一个看起来像结果的对象。

### Pi 的 mcp.json 认 `enabled: false`，不认 `disabled`；ZOTERO_LIBRARY_TYPE 要单数（2026-10-08）

症状一：MCP 面板里关掉的服务器（以及 `/zotero-setup` 注册的「默认关闭」zotero）照样被 pi-mcp-adapter 启动。根因：`~/.pi/agent/mcp.json` 和项目 `.pi/mcp.json` 是 Pi 自己的格式，adapter 5.x 用 `translatePiMcpServer` 翻译，只把 `enabled: false` 变成禁用，`disabled` 当未知字段丢掉；`.mcp.json`、`~/.config/mcp/mcp.json`、`mcp-adapter.json` 才是 adapter 原生格式（`disabled: true`、`excludeTools`）。修复：`McpService` 按文件方言写字段（Pi 文件写/删 `enabled`，原生文件写/删 `disabled`），读取时两种都认，启动时把用户级 Pi 文件里遗留的 `disabled: true` 改写成 `enabled: false`；`test/mcp-enabled-adapter-sdk.test.ts` 用打包的 adapter 实际验证被关掉的服务器不会启动。

症状二：在设置 › Zotero › 网页 API 保存密钥后，zotero-mcp / zotero-cli 的网页 API 请求全部 404，URL 是 `https://api.zotero.org/userss/<id>/…`。根因：Drone 往 process.env 注入 `ZOTERO_LIBRARY_TYPE=users`，MCP 子进程继承后交给 pyzotero，pyzotero 自己再补一个 "s"。修复：注入单数 `user` / `group`（`research/src/zotero-library.ts`），Drone 自己的读取方（`zoteroWebApiConfig`、对账 reconciler、网页 API 状态）两种拼写都认；`/zotero-setup` 生成的条目也显式写 `ZOTERO_LIBRARY_TYPE`。
