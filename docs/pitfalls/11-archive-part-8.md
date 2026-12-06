# 历史坑点归档 11（按时期分卷 #8）

> 返回主索引：[../PITFALLS.md](../PITFALLS.md)

## 重复类型定义会让生成的公开契约长出 `Host*` / `Contract*` 消歧别名（2026-11-24 记录）

`packages/plugin-api/src/ui-wire.ts` 是生成的（`scripts/generate-knowledge-ui-contract.mjs`
按 `packages/plugin-api/scripts/knowledge-ui-contract.json` 的有限清单产出）。生成器给
**同名但来自不同文件**的类型加前缀消歧：plugin-api 拥有的加 `Contract`，shared 拥有的
加 `Host`。

所以已发布的 plugin-api 1.2.0 里有一批 `HostKnowledgeGraph`、`HostKnowledgeOverview`、
`HostKnowledgePage`、`HostWikiReviewItem`、`ContractKnowledgeReadRecord` 这样的名字。
它们**不是有意设计的对外 API**，而是 `packages/shared/src/knowledge.ts` 与
`packages/plugin-api/src/knowledge.ts` 各存了一份同名词条（`KnowledgeGraph`、
`KnowledgeReadRecord` 等 17 个）造成的。

删掉 shared 里的第二份定义后，别名自然消失——契约内容逐字不变，变的只是名字。
但这是**已发布包的导出表面变化**，属于破坏性变更。

判断这类去重是否安全，要看三件事：

- 用 TS Compiler API 做**双向** `isTypeAssignableTo`（单向会漏）。跨声明比较两个结构
  相同、泛型参数身份不同的接口（`A<T>` / `B<T>`）会得到 false，那是**假阳性**，不是
  真实差异——用最小复现确认过。
- 文本比较的"差异"要人工看：内联对象末尾多一个分号（`{ a: number; }` vs
  `{ a: number }`）在 TS 里是同一个类型。
- 生成物的前缀变化要用「剥掉前缀后逐条比对 body」来验证，而不是看 diff 长度。

另一个坑：`export type { X } from "..."` **不会**把 `X` 引入当前文件的作用域，同文件里
其他接口引用 `X` 会报 `TS2304`。要 `import type { X } from "..."` + `export type { X }`
两步；只写后者 Biome 会报 `noUnusedImports`。

教训：判断"能不能去重"之前，先查生成器/序列化器是否给这类重复起了消歧别名。重复定义
会把内部冗余泄漏成公开 API 表面，让"内部重构"变成"破坏性变更"。

## 用类型检查器断言「模块导出了哪些名字」既慢又看不见纯类型导出（2026-11-26 记录）

`packages/shared/src/barrel-shadowing.test.ts` 要钉住一件事：shared 的 barrel 从
`@gyoungwe/plugin-api/knowledge` 显式转发了 9 个名字，而这 9 个名字同时也能通过
`export *` 从宿主自己的 contract 模块到达。显式块优先，所以消费者拿到的是 plugin-api
的那份声明。

原来的写法用 `ts.createProgram` + `checker.getExportsOfModule` 求这个事实。两个坑：

1. **慢**。`origin/main` 上这个测试就要 4.4 秒，逼近 vitest 的 5 秒上限；本分支新增
   plugin-api 模块后直接超时。profiling 显示 `createProgram` 约 1.5–2 秒，
   `getExportsOfModule` 在 1178 个导出的 barrel 上单次 1.18 秒。
   改用语法层读取（`ts.createSourceFile` + 遍历 `ExportDeclaration` 的具名导出）
   只花 5 毫秒。

2. **看不见纯类型导出**。改写时先用了 `keyof typeof PluginKnowledge` 来断言「plugin-api
   确实提供了这 9 个名字」——但 `typeof` 拿到的是**值**导出空间，这 9 个名字全是
   `export type`，一个都不在里面。断言通过却什么都没证明。
   正确写法是在**类型位置**逐名引用：`expectTypeOf<PluginKnowledge.VersionedRecord>()`。
   少一个声明就是编译错误，比任何运行时断言都强。

教训：`typeof` 一个模块类型只覆盖该模块的值导出。模块只导出类型时，`typeof M` 的
`keyof` 是空的或只含常量；「检查模块提供了某个类型」必须用类型位置引用，不能用
`keyof typeof`。

另一个坑：改写这类测试要证明它**还能失败**。做法是把 barrel 的显式转发块删掉再跑一次，
确认报出 9 个缺失，然后按字节还原。

## 给工作区补产物时 `cp -R` 进已有目录会嵌套（2026-11-23 记录）

补 gitignore 的产物时，`cp -R <主检出>/vendor <工作区>/vendor` 在目标目录**已经存在**时，
会把源目录整个拷成 `<工作区>/vendor/vendor`，真正要用的 `vendor/plugins` 依然缺失，
测试报 `ENOENT ... vendor/plugins/pi-knowledge`——看起来像代码把路径算错了。
`.pi/` 同理会变成 `.pi/.pi/`，里面的 `knowledge-worker.mjs`、`npm/package.json`
都在错的位置。

补产物要拷目录的**内容**（`cp -R 源/. 目标/`）或逐个文件拷，拷完用
`diff -rq <主检出>/.pi <工作区>/.pi` 对一遍；`git status` 里冒出 `?? vendor/vendor/`
这类未跟踪目录就是信号。

## 只在「启用开关」处审批，覆盖不到内置包（2026-11-23 记录）

安装期的凭据与网络策略审批，最自然的位置是插件的启用开关。但内置包（如 pi-research）
**默认开启**、从不经过启用开关；功能上线前就已启用的包也一样。只在开关处问，
它们会一直拿不到批准——要么静默降级（拿不到宿主保管的 Zotero key），要么静默停用，
两者都违反「拒绝 = 不启用，且不能悄悄失效」（D-CRED-2）。

所以审批有三个入口：打开开关时、主窗口首次显示时（内置包与已启用的包）、
安装或更新包之后；同一时刻只弹一个框。未批准的包不运行，设置里显示为未启用。

## 工作区里的软链 node_modules 会让构建产物带上别的检出路径（2026-11-23 记录）

历史 v1 重锁曾要求重建 tarball；当前 v2 只采用已验证 Release 资产的源提交与 SHA-256，禁止用本地重建代替。以下保留为显式 `--worktree` 开发构建的路径漂移教训。把主检出的
`node_modules` 软链进工作区后重建，`esbuild` 会把**解析到的绝对路径**写进
`dist/*.mjs`，于是同一个源码在主检出和工作区打出**字节不同**的产物，
`build-manifest.json` 随之漂移上千行——看起来像改了代码，其实只差一个路径。

修法：把主检出的 `node_modules` **复制**进工作区（不是软链），在干净依赖下
重建；重建后 `diff -rq` 对一遍产物，应当逐字节相同。

当前重锁要核对 Release tag 的源提交、资产元数据、`SHA256SUMS` 和下载字节 SHA-256；npm lock 的 URL 与 SHA-512 SRI 也必须对应同一压缩资产。冷下载与离线复用均需验证，本地重建哈希不能替代这些证据。

## 2026-11-26 · 扩展重建的字节增长与行数棘轮

`check-bloat` 将本次变更中已追踪的顶层 `.pi/extensions/*.mjs` 视为一批，按所选快照相对 `HEAD` 汇总物理行差与字节差。整批无二进制内容、总行差 ≤ 0 且总字节净增 ≤ 50 KiB 时，允许个别 bundle 增加行数或字节数；超限时门禁逐个报告批次成员（包括缩小或删除的文件）。已删除的产物在所选快照中按零行零字节计算。`--staged` 按 index 核算整批。新增扩展产物一律拦截，`dist/`、`ui/bundle.js`、`ui/styles/generated.ts` 与子目录产物继续执行 50 KiB 字节棘轮。业务净减只计算业务源码，因此仅改门禁会在 `--require-net-decrease` 下报 `[业务净减未达标]`。
