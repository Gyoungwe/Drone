# 历史坑点归档 09（按时期分卷 #6）

> 返回主索引：[../PITFALLS.md](../PITFALLS.md)

## 2026-11-22: 组合根必须读宿主的存储账本，不能猜宿主的目录布局

`packages/backend/src/services/p5-host-composition.ts`（Z2）第一版把 P5 事实日志放在
`${userDataDir}/p5-facts.json`。但宿主的存储账本早已把它登记在 `${agentDir}/p5-facts.json`
（`storage/agent-entries.ts` 的 `agent-p5-facts`）。`createP5FactStore` 会校验路径与账本登记
一致，不一致就抛 "P5 fact storage registration does not match the journal" —— 在生产里这是
桌面启动即崩，不是"路径不对"。组合根现在从账本读路径，只有宿主没登记时才退回自己的目录。

单元测试之所以没抓到：fixture 的 `userDataDir` 和 `agentDir` 是同一个目录，两条路径相等。
**能区分两条路径的 fixture 才能证明这一点** —— 现在测试用两个不同的目录。

教训：**组合根是"宿主怎么放的"唯一权威，自己拼一个路径等于在猜测宿主的布局。**

## 2026-11-22: 新建 worktree 的完整环境清单

一个全新的 git worktree 要跑起测试，缺的东西比想象的多：

- `node_modules`（可从主 checkout 软链，但插件 API 包必须单独构建：`npm run build -w @gyoungwe/plugin-api`）
- `vendor/plugins/`（被 gitignore，必须 `npm run fetch:plugins`；旧 pi-core 会和 `plugins.lock.json` 对不上）
- `packages/desktop/plugin-packages/node_modules/`（内置包，由 `fetch:plugins` 顺带 stage；缺了它，
  `builtin-packages` 和一批 knowledge/zotero 测试会失败）
- `.pi/extensions/knowledge-worker.mjs`（由 `fetch:plugins` 从 pi-knowledge 复制）
- `packages/desktop/plugin-packages/node_modules/@gyoungwe/pi-core`（有些测试直接读这个路径）

缺任何一样，失败信息看起来都像代码坏了。**先分清"哪些失败是我的"和"哪些是环境缺件"，
再动手** —— 用干净树（stash 后）跑一遍同一个失败集合，是最快的分界。

## 旧的工单分支可能停在过期的 base 上（2026-11-22 记录）

`.local/tickets/blocked/` 里的工单带着创建时的 base 提交。工单所属的 worktree 分支
（如 `codex/T165-p5-batch-ports`）在之前一轮里被创建过，它仍指向旧 base（`77642593`），
而不是当前的 `origin/main`（`69ddfbf1`）。直接在那个 worktree 里写代码，测试会通过，
但 PR 会带着一堆与主线脱节的 diff。

开工第一步要确认三件事：`git rev-parse HEAD` 与 `origin/main` 的关系、工作区是否干净、
分支是否已经存在且指向别处。已经存在的分支用 `git reset --keep origin/main` 重放
（未跟踪的新文件不受影响，已跟踪的改动先 `git diff > patch` 备份再重放，
因为 `--keep` 在索引与目标不一致时会拒绝）。

重放后必须重跑全部门禁：base 上可能已经改过同一处的语义。本例中 T2 在
`df7bc4fc` 改了中止语义——中止的项目状态未知时，批次结果是 `blocked` 而不再是
`cancelled`，我按旧 base 写的断言因此失败。**测试期望过时和代码有 bug 长得一样，
先确认 base 上那个函数的当前规则。**

## 新增 JsonStore 必须引用字面量 storage id（2026-11-22 记录）

`packages/backend/src/storage/registry.test.ts` 会扫描每个 `new JsonStore(` 构造点，
要求它附近出现一个**字面量**的已登记 id（`"agent-..."` / `"desktop-..."`），
并统计构造点总数。用变量（`storageId: entry.id`）会让这条检查拿到 0 个 id 而失败。
新登记的条目还要同步 `packages/backend/src/storage/agent-entries.ts`，
并把该测试里的 site 总数 +1。总数是硬编码的，所以每加一个 JsonStore 都要改。

## 接口里的方法签名不能加 readonly（2026-11-22 记录）

`readonly` 只对**属性**和函数签名声明有效。写成

```ts
interface Ports {
  readonly jobOf(request: Request, source: Source): Job | undefined;
}
```

是 TypeScript 语法错误，biome 会报
`readonly modifier can only appear on a property or signature declaration`，
而且因为是解析错误，**同一个文件里的格式问题也会一起报不出来**——
先看最上面那条解析错误，别被后面一堆格式 diff 带偏。

正确写法是给参数和返回类型加 `readonly`，方法名本身不加：

```ts
interface Ports {
  jobOf(request: Request, source: Source): Job | undefined;
}
```

## 同名但形状不同的两个对象，别让比较函数吃错形状（2026-11-22 记录）

T164 里 `sameKey(binding, key)` 被两处调用：一处传存储的 `RerunBinding`，
一处传查找用的 `P5RerunBindingKey`（后者包着 `request` 而不是裸的 `requestId`）。
类型检查没抓住，因为形参被声明成了宽泛的结构；运行时报
`Cannot read properties of undefined (reading 'requestId')`。

比较函数应该只吃**两边都有的那几个字段**，调用前先把 key 投影成同一形状
（本例是 `keyOf(key)` 把 `key.request.requestId` 提成 `key.requestId`）。

## 插件层会遮蔽端口层的守卫（2026-11-22 记录）

`p5-rerun-lifecycle.ts` 在调用端口**之前**就自己短路了终态
（`terminal(accepted.run.status) ? accepted.run : await ports.status(...)`）。
所以一个「终态不被降级」的守卫写在端口里，经由插件的测试**根本碰不到它**：
插件先返回了，端口的代码从未执行。回滚端口的修复，测试照样全绿。

要验证端口自己的守卫，必须**绕过插件直接调用端口**：

```ts
const state = await ports.status(run, context);
expect(state.status).toBe("cancelled");
```

同理，「cancel 不降级终态」也要直接调 `ports.cancel(run, context)`，
并断言 compute 的 `cancel` 一次都没被调用。

## collect 之前必须先 reconcile（2026-11-22 记录）

`ComputeService.collect` 读的是**存储里**的作业状态，而这个状态要等
`compute.status` 触发 reconcile 后才更新。刚跑完的作业在存储里还是 `queued`，
直接 collect 会失败于 `Artifacts can only be collected from a succeeded job`——
这条错误信息完全误导人，看不出真正的原因是「状态还没同步」。

端口在 collect 之前先调一次 status，让状态落地，然后再收集。

## 测试夹具的 executor 必须是状态化的（2026-11-22 记录）

固定返回 `{ status: "succeeded" }` 的 executor 会让两件事测不出来：
cancel 永远无法生效（因为作业看起来已经成功），
「作业已终态」和「作业仍在运行」两种情形也无法区分。

让 executor 持有一个可变的 `remoteStatus`，cancel 时把它置为 `cancelled`，
这样 cancel 测试要显式地先让作业处于 running。

## 同一份 JSON 上的第二个 store 不共享订阅者（2026-11-22 记录）

事实日志的 `subscribe` 是**按实例**注册的，不是按文件路径注册的。
测试里另开一个 `createP5FactStore` 指到同一个文件，然后往它 append，
组合根持有的那个 store 收不到任何通知，交付机制永远不醒。

于是测试看起来「通过」了——它根本没触发交付。要让 append 唤醒交付，
必须写进**组合根自己的那个 store**：

```ts
const composition = createP5HostComposition(options, authority);
const facts = composition.facts;   // 不是另开一个 store
```

这个坑的危险之处在于它让守卫**看起来是有效的**：把 release 的修复回滚掉，
测试照样全绿。只有真正把写入接到组合根的 store 上，回滚才会让测试变红。

## 守卫在「产物恰好存在」时是无效的（2026-11-22 记录）

「真实产物缺失时报 NOT_RUN，绝不 PASS」这条守卫，在产物存在时是**测不出来的**：
把 `existsSync` 的判断改成 `continue`，测试照样全绿。

要让这条守卫可验证，就得让它对着一条**一定不存在**的路径也跑一遍：

```ts
it("reports NOT_RUN instead of passing when a real artifact is missing", () => {
  expect(() => {
    for (const path of [missingRuntime, shipped]) {
      if (!existsSync(path)) throw new Error(`NOT_RUN: ...`);
    }
  }).toThrow("NOT_RUN");
});
```

否则这条守卫只是一句注释：它读起来像门禁，实际上一旦失效没人会发现。

## 断言写在 textContent 上，守卫就是空的（2026-11-22 记录）

`textContent` 只有元素的**文本**，没有属性。所以

```ts
expect(html).toContain("installed-badge")   // html 是 textContent
```

断言的是「正文里出现了 installed-badge 这几个字」，而不是「挂载了一个
`data-testid="installed-badge"` 的元素」。宿主自己的默认渲染里没有这几个字，
于是这条断言在**贡献根本没挂载**时也会通过。

要断言 DOM 结构，用 `innerHTML`：

```ts
expect(html).toContain(`data-testid="installed-badge">${surface}`);
```

这条坑和「守卫在产物恰好存在时无效」是同一类：**断言比守卫弱**。
守卫失效时测试不报警，只因为断言问的问题更小。

## 渲染环境的选择会决定 zustand 读到什么（2026-11-22 记录）

zustand v5 的 `useStore` 在 SSR（`renderToStaticMarkup`）下走
`getServerSnapshot`，返回的是**初始 state**，不是当前 state。
所以在 node 环境里用 `renderToStaticMarkup` 渲染 store 驱动的组件，
读到的永远是初始值——看起来像「注册了但没挂上」。

需要 DOM 的组件断言要在 jsdom 下做。但 jsdom 有自己的 `Uint8Array` realm，
esbuild 的启动前置检查会失败：

```
Invariant violation: "new TextEncoder().encode("") instanceof Uint8Array" is incorrectly false
```

修法是把 Node realm 的 `Uint8Array` 装成全局：

```ts
globalThis.TextEncoder = TextEncoder;
globalThis.TextDecoder = TextDecoder;
globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as never;
```

注意 `Buffer.prototype.constructor` 是 `Buffer` 不是 `Uint8Array`，
要取它的原型再取构造函数。

## 清单里声明了，不等于有人接（2026-11-22 记录）

`drone.p5` 这个清单块接受六个字面量：`bytes`、`exportBundle`、`batch`、
`rerun`、`critic`、`delivery`
（`packages/desktop/src/main/ui-plugins/installed-p5-optins.ts:6`）。
解码器会认它们，值也对得上，但**只有 `bytes` 真的被任何 handler 读过**
（`packages/desktop/src/main/ui-plugins/p5-byte-runtime-capabilities.ts:174`）。

另外五个是被解码器收下然后丢掉的。插件声明了 `drone.p5.rerun = "request"`，
宿主照样什么也不给它——因为没有 handler 去读这个声明。

所以「解码器接受这个字段」和「这个能力可用」是两件事。写注册门禁文档时
必须按**能力**列，不能按**声明**列；否则文档会声称一个不存在的可用性。
