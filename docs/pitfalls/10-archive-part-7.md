# 历史坑点归档 10（按时期分卷 #7）

> 返回主索引：[../PITFALLS.md](../PITFALLS.md)

## 补丁脚本断言了子串，却什么都没改（2026-11-22 记录）

验证守卫时用 Python 脚本回滚一行代码，脚本里是：

```python
old = "\t\t\t\t{masterOn &&"   # 四个 tab
assert old in s                  # 通过了
s = s.replace(old, new)          # 但文件里是三个 tab
```

`assert` 检查的是不带缩进的子串，所以**断言通过而替换没发生**。
测试全绿，回滚根本没落地——看起来像「守卫不承重」，实际是「守卫没被回滚」。

教训：`assert` 的条件和 `replace` 的条件必须**逐字符相同**，
或者改完立刻回读校验：

```python
open(p, "w").write(s)
assert new in open(p).read(), "the revert did not land"
```

回滚实验的目的是看测试变红；回滚没落地时，看到的绿色什么都不能说明。

## 一个 JSON 文件里的多项写入会互相覆盖（2026-11-22 记录）

P5 的 receipt 台账是一个 JSON 文件，里面每个 receipt 占一项。
`acceptReceipt` / `finishReceipt` 的写法是：

```ts
const before = await readSnapshot(storage.path);   // 队列外读
if (existing) return existing;                     // 队列外判断
return persistReceipt(storage, before, [...before.receipts, receipt], receipt);
                                                 // 队列内写
```

`JsonStore` 只串行化**写**。读在队列外，两个并发 accept 会读到同一份 `before`，
第二个写的 `next` 是基于旧列表构造的，写进去就把第一个 receipt 冲掉了。
更糟的是提交前的字节版本校验会发现台账变了，于是抛 `STATE_CONFLICT`；
而这个 requestId 又确实不在文件里，于是调用方把它当成冲突、
观察者转成 `PERSISTENCE_PENDING`——**effect 从没跑，receipt 也从没写**。

症状是测试挂死，不是报错：等待 `promise` 的那一行永远不 resolve。

修法不是重试。重试分不清「另一个 receipt 并发写进来了」和「文件被外部改了」——
重试会把外部修改覆盖掉。正确做法是让**读-判断-写成为临界区**：

```ts
function withLedgerLock<T>(path: string, operation: () => Promise<T>): Promise<T> { … }
```

锁按台账路径索引，进程内所有 store 实例共享，所以同一个文件上的两个 store 也会互斥。
锁**永远在 `JsonStore` 队列之前**拿，不能在之后——否则两个队列互相等待，死锁。

教训：只要一个 JSON 文件里存多项、每项的写都要「读全量 → 改一项 → 写全量」，
读就必须在写队列里面。「`JsonStore` 串行化了写」不等于「读改写是原子的」。

## 一个 `string` 字段被两层当成两种东西（2026-11-23 记录）

`approvalDetail` 从后端 capability handler 一路传到桌面审批对话框，全程是 `string`，
但**后端和桌面理解的不是一回事**：

- 后端 `runtime-capabilities.ts` 把它当**审批类别**，比如 `"application-state-write"`，
  用来标记「这是一次写」；
- 桌面 `runtime-host.ts` 把它当**给用户看的提示正文**，直接塞进对话框的 `detail`。

于是「一次写」在两层里长得不一样，谁都没错，合起来就是错的：后端以为桌面会解释这个类别，
桌面以为这是正文。改文案的人找不到地方改，改语义的人不知道会改掉对话框。

这次要接上审批文案时，暴露出来的是第三件事：**已批准的双语文案是一组四元组**
（`{title, summary, approve, deny}`），而 `showMessageBox` 的现成对话框是
`{title, message, detail, buttons}`——`summary` 对 `detail`，`approve`/`deny` 对 `buttons`，
但**标题没有对应位置**。硬塞只能塞一部分。

修法不是把 `approvalDetail` 改成联合类型。改成 `string | 结构体` 会波及
二十来处生产者、消费者和它们的断言。改成结构体又会让每个生产者都得造一个结构体。

做法是**加一个平行的可选字段**：原有的 `approvalDetail` 一字不改，
另加 `approvalReview`，类型是 `P5ApprovalReview`——**只有事实，没有文案**。
后端产出事实，桌面用自己那份已批准的文案表渲染。
字段一路走 `handler → broker → invocation → coordinator → approve`，全是后端进程内，
不跨 IPC，所以类型改动只落在后端几个文件里。

教训：一个 `string` 走了五层没人发现它有两种含义，是因为它**在两层都碰巧合法**。
凡是同一个字段在两端被解释成不同的东西，先把它拆成两个字段——
一个存机器读的事实，一个存给人看的文案，别让一个字符串同时当两种契约。

## 工作区里的构建产物被 gitignore，测试会神秘地失败（2026-11-23 记录）

在 `Drone-worktrees/<repo>-<T>` 里跑测试，150 个用例挂掉，日志里是
`Tool fixture_webdav not found`——插件明明发现了、运行时明明加载了，工具却没注册。
主检出跑同一个用例是过的，两个检出的源码逐字节相同。

差别不在源码，在**没进 git 的东西**：

- `packages/desktop/dist/`、`packages/desktop/out/`、`packages/desktop/plugin-runtime/`
- `packages/desktop/src/lan-web/dist/`、`packages/desktop/resources/research-skills/`
- `packages/desktop/plugin-packages/node_modules/@gyoungwe/*`（暂存的插件包）
- `vendor/plugins/`、`packages/plugin-api/dist/`

这些都被 `.gitignore` 排除，`git worktree add` 不会带过去。插件的宿主运行时、
暂存的包和 MCP 运行时资源都从这里加载，缺一个，插件就**加载了但没能力**——
比干脆加载失败更难查。

第二个坑更隐蔽：`node_modules` 通常是**软链到主检出**的。这样
`node_modules/@drone/backend` 指向的是主检出的源码，工作区里新加的
backend 类型在桌面端的 `typecheck` 里看不见，报的是
`Property 'x' does not exist on type 'y'`——像是类型写错了，其实是解析到了别的检出。
`@drone/*` 是工作区包，不能软链主检出，得软链工作区自己；
其余依赖仍然可以共用主检出的 `node_modules`。

教训：工作区跑出「源码明明一样、主检出却能过」的失败，先怀疑**没进 git 的产物**，
再查**模块解析到了哪一份**。这两样都不会出现在 `git status` 里，
`git status --ignored` 才能看到。

## 打包态的第一方包不在 asar 里（2026-11-24 记录）

写「从安装根扫描已安装包」时以为 `require.resolve` 的路径就够了。开发态成立，
打包态不成立：

- asar 里只有 `@gyoungwe/plugin-api`；第一方包在 `Resources/plugin-packages/node_modules`
  和 `Resources/pi-packages/node_modules`（`plugin-packages` 是 `plugins.lock.json` 里
  `builtin: true` 的只读内置，`pi-packages` 是 Pi 包运行时）
- backend 打包后在 `app.asar` 里，向上走模块链找不到 `Resources/`

所以根列表必须显式包含 `process.resourcesPath`（Electron 打包态才有，checkout 里没有）。
少了这一条，插件页在开发态全绿、打包后全部退化成 `unavailable`。

教训：凡是「从磁盘发现东西」的逻辑，都要问一句**打包后这个东西在哪**。
`process.resourcesPath`、`app.getPath("userData")`、`__dirname` 在打包态指向的位置
完全不同，不能只按 checkout 布局写。

## worktree 重建产物会把软链目标写进绝对路径（2026-11-24 记录）

在 `Drone-worktrees/` 里重建打包产物时，若 `node_modules` 是指向主检出的符号链接，
打包器会把依赖的真实位置写进产物的注释里：

```text
// ../../../../../Users/<user>/Documents/ChatGPT/drone-plugins/node_modules/typebox/build/...
```

原本是 `// node_modules/typebox/build/...`。这类差异在 diff 里会放大成几千行噪音
（pi-knowledge 一次重建是 2572 行，其中几乎全是路径前缀变化），而且它**不会让构建或测试失败**，
提交后就会污染下游仓库。

判断方法：重建后 `grep -c "Users/" <产物>`。已提交的产物应当是 0。

修法：在工作区里真正执行一次 `npm ci` 解除软链，再重建，产物就恢复成相对路径。
解除软链后 diff 会缩到真实变更量（同一例是 415 行）。

教训：工作区里重建产物后，先核对 diff 规模是否与源码改动量相称；
不相称时先查产物里有没有本机绝对路径，再决定要不要提交。

## 技能瘦身会改掉 WikiSkill 演化门禁的基线语义（2026-11-24 记录）

把 `.pi/skills/research-workflow/SKILL.md` 从 21 KB 拆成 3 KiB 索引加
`references/*.md` 子卡时，逐字检查发现三处「规则还在，但读它的地方变了」：

- **WikiSkill 演化门禁**：`research-wikiskill.ts` 的 `safetyChecks()` 只检查**候选
  文件**本身是否含 `local`/`evidence`/`parent`/`archive`/`claim`/`unverified`/`browser`。
  索引本身缺了 `unverified`，若有人基于瘦身后的索引起草候选，门禁会直接判
  "missing required safety concept" 拒掉——不是内容丢了，是校验面窄了。
- **演化基准打分**：`evaluateSkill()` 用 `pi --skill <file> --no-builtin-tools` 评测，
  被测模型**没有 read 工具**，跟进不了 `references/` 里的子卡。基线分会在拆分后
  变低，演化门禁的"不劣于基线"阈值也跟着漂。
- **安全门禁的语义**：常驻技能靠 `alwaysWith: research` 常驻，但 Pi 的
  `formatSkillsForPrompt` 只投 name/description/location，正文要模型自己 read；
  `extension.ts` 里 "Read only the selected SKILL.md and task-required references"
  是这条渐进披露路径的宿主侧表述。

教训：拆技能前先查**三处消费它的地方**——安全校验函数、基准评测、以及注入
上下文的提示构造。字面完整性检查只能证明「文本没丢」，证明不了「规则还在
生效路径上」。凡是「内容进子文档」的拆分，都要确认每个消费方要么会跟进子文档，
要么本来就只读索引。

打包侧无风险：`electron-builder.yml` 是整目录复制
`.pi/skills/research-workflow` → `research-workbench/skills/research-workflow`，
`references/` 随目录走，不会漏。
