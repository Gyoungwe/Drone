# 历史坑点归档 06（按时期分卷 #3）

> 返回主索引：[../PITFALLS.md](../PITFALLS.md)

## 2026-10-27：候选插件与干净宿主检查

根 `pretypecheck/pretest/prebuild` 会从 v2 `plugins.lock.json` 下载、验证并 staging Release 资产。本地候选包的定向测试通过后，若锁仍指向旧版，下一次根命令会丢失新 host exports。插件先发布并验证 Release，再同步宿主锁、manifest URL 与 npm lock；安装前用 `fetch:plugins -- --prefetch` 验证资产并预热 npm cache。开发仅显式 `--worktree` 配合 `DRONE_PLUGINS_DIR`，不能证明锁定安装通过。

独立宿主 checkout 没有 sibling `drone-plugins` 或已忽略的沙箱二进制。默认 `npm test` 在 pretest 按既有 checksum lock 准备 Node runtime；公开 UI 包集成测试只接受 `check:public-plugin-host` 提供的真实安装目录，默认宿主测试保留空安装根与自包含 fixture 覆盖，不回退读取另一仓库源码。缺少外部包时该集成用例明确跳过，不能算公开包验收通过。


### Managed native 工具不能只传 name/description/schema

现象：包加载成功，但 outputSchema、namespace、executionMode 等标准字段消失，execute 的 onUpdate 永远是 undefined。原因：受限 worker 注册回执只提取基础四项，调用协议也没有 progress 消息。处理：显式传输标准 JSON 字段；不能序列化的 prepareArguments/prepareLoadout/renderCall/renderResult 在加载时报错；进度绑定尚未结束且未撤销的调用 ID，取消和迟到回调不得串给其他 attachment。`native-tool-protocol-sdk.test.mjs` 用真实 SDK/受限进程回归。普通第三方沙箱也需从两条 SDK 注册路径传入 observer，不能仅修改 worker；共享 `tool-progress.ts` 的进度边界 schema。不能借此切片宣布全 API 兼容。

### npm ci 不会清掉已从 workspace 删除的包内缓存目录

复用旧 checkout 验收任务包迁移时，`packages/tasks` 的已跟踪源码均已删除，但旧 `packages/tasks/node_modules` 空壳仍可能存在。根脚本的源目录删除检查因此会失败，而各 workspace 测试已通过。先核对该临时 checkout 的目录确实只剩旧依赖缓存，再清理这个缓存；不要修改门禁把真实源码残留当作通过。首次失败与完整重跑见 `native-plugin-owner-migration-2026-10-28.json`。这不是产品源代码修复，干净来源和缓存残留应分别记录。

- 扩展 UI 动作不能用普通 prompt 的未知 slash 回退：SDK 1.1 会把未注册命令当作模型输入。API 1.3 的 `sessions.command` 直接从当前 SDK runner 取 command/context 并调用 handler，缺失明确失败；handler 异常通过同一 runner 的 onError 诊断并向调用者失败。UI 卸载不等于 native owner 卸载，包设置到 native 生命周期的动态发现仍需独立接线。

### Discovery 的 closed 状态不能代替资源关闭

杀死 Docker CLI 并不保证 daemon 内的容器已停止。每次 runner 使用唯一容器名和 ownership label；取消、超时、关闭和 dispose 必须等待 CLI 退出，只删除 label 匹配的自有容器，再以成功的 daemon 查询确认精确名称不存在。inspect 非零可能是 daemon 故障，不能据此报告清理成功。`DiscoveryRunner.run` 以 `DISCOVERY_CLEANUP_FAILED` 保留无法验证清理的错误，插件 execute/close/dispose 必须继续拒绝；迟到的执行不能将 closed 恢复成 ready。

真实容器首次运行暴露 `--mount type=bind,...,rw` 无效，移除末尾 `rw`（bind 默认可写）后通过。验收不得依赖隐式拉镜像；本轮仅使用已缓存的 python:3.12-slim，`--pull=never`。本机出现 tag inspect 失败而 image ID inspect 成功的情况，保留失败并使用同一已缓存镜像的完整 ID 验证，未 pull 或 retag。完整 B5 UI 与正式安装包须单独验收。


### Optional tuple item 不等于兼容较短 IPC 参数数组

TypeBox 的 `Type.Tuple([... Type.Optional(...)])` 在此项目的运行时 Check 中仍拒绝原四参数调用。`PluginRuntimeContract.invoke` 的兼容合同显式使用四参数 tuple 与带 request ID 的五参数 tuple 联合；主进程 IPC 回归必须实际调用两个形状，不能只依赖 TypeScript optional 参数通过。取消传输只发送 request ID，AbortSignal 留在 renderer/main 各自的实际生命周期中。

### 隐藏 provider delta 后误报模型沉默

原生 delivery 投影会隐藏未经发布的 `message_update`。若 `ModelWaitMonitor.inspect` 位于投影之后，持续有 provider 事件的会话也会进入等待甚至被自动中止。活动计时必须在投影前读取事件类型；正文仍只经投影进入 reviewer、trace 和 UI。测试用显式 `NativeSessionDelivery` 关闭策略验证隐藏流量仍恢复等待，另验证普通会话不会因 `DRONE_KNOWLEDGE_DIR` 存在而隐藏流量。该定向 RED→GREEN 不替代真实安装包验收。

### 未发布 API 候选与 file: 依赖门禁

私有 API 1.3.0 在两仓库必须使用同一候选产物，不能指向另一个源码 checkout，也不能借此放行插件运行依赖。`scripts/plugin-api-dependency-policy.mjs` 只接受私有插件工作区根的 `devDependencies.@gyoungwe/plugin-api`，路径必须为本仓库 `vendor/gyoungwe-plugin-api-1.3.0-<8位源码前缀>.tgz`。双仓库 HEAD 已提交的普通文件须逐字节一致，归档内部包身份、宿主合同版本与 package-lock 的 resolved/version/SHA-512 均须吻合；符号链接、未提交或修改的产物不通过。其他 `file:`、`workspace:`、绝对/相对源码依赖继续失败。1.3.0 公开后改回公开版本并删除此迁移例外；本地候选门禁不代表 npm 已发布。

### channel-watch 恢复订阅一次性超时（原因未确认）

`4abdae43/253c47e` 的独立全量门禁首次在恢复订阅后的 2000ms 内未收到文件监听唤醒，backend 其余 1987 项通过。原失败日志保留；同目录定向完整文件 20 项通过，随后该用例 4 路并行共 20 次均通过，完整同源码重跑 backend1988/17 skipped、Desktop934/1 skipped、root25/25 通过。首次压力脚本曾使用重复 config 路径，在测试前退出，不能当作产品复现证据。没有修改生产代码、超时或断言；根因仍待稳定复现，完整重跑通过不代表已经修复。见 `native-plugin-ui-model-cohort-2026-10-28.json`。

后继 `93d2ad1f` 独立全测再次在此处失败。实际 watcher 与独立原生监听的 64 目录诊断复现了漏事件；原生差分探针还观察到只有目录名的事件。`ChannelWatcher` 后继改用共享 mtime/size 快照识别实际变化，原生提示触发快速扫描，现有 5 秒轮询在 watch 模式也运行；只报告变化文件，保留逐文件防抖与 stop/代次检查。扫描只忽略实际消失项，其他 IO 错误不被当作空目录。四项确定性回归覆盖目录提示、完全无提示、去重/停止、嵌套与符号链接忽略；生产默认对账间隔的 64 目录实测全部收到变化，独立原生监听静默的 11 例也被恢复。扩展集成测试等待窗口据此覆盖真实 5 秒对账与防抖，不再假设每次都有即时原生事件；原始失败仍保留，最终根门禁与安装包需另验。


### 直接调用 operation.execute 不能证明 IPC/运行时合同通过

模型评审的只读 `modelReviewInfo` 只接受 revision/id/hash/profile；写操作另外要求 acknowledged/autoApply。直接适配器测试忽略未用字段时看似成功，真实 packed owner 的 broker 会按 additionalProperties:false 拒绝复用写 DTO。回归必须跨真实 registry/worker 调用，并分别构造读 DTO 和写 DTO；不要放宽 schema 来让 fixture 通过。详见 `native-plugin-knowledge-model-command-2026-10-28.json`。

### Pi 1.1.0 abort 不会自动拦截迟到的 message_end 发布

真实 SDK 会 await subscriber/extension hook，所以持有 message_end 时 prompt、waitForIdle、abort 都等待；但已有 hook 迟到返回后，SDK 仍会公开并持久化它修改的正文。普通注册顺序也不能保证最后一个 hook。钉版 host-only delivery boundary 放在全部 SDK hooks 之后、公开/append 之前，再核对真实 run signal；取消/失败只保留安全 SDK envelope 与实际 toolCalls，dispose 后不再 append。源码与真实 RED→GREEN 见`releases/native-publication-sdk-fence-2026-10-28.json`（历史回执已归档清理），完整 managed owner/consumer 尚未完成。

### 原生 SDK 的 dispose 不会代发扩展 shutdown

Pi 1.1.0 的 `AgentSession.dispose()` 只中止/失效内部运行时，不会发出 `session_shutdown`。独立 SDK 子进程若只调用它，扩展拥有的 writer lease 会留下，并正确阻止后继 writer。嵌入端必须执行公开 extensionRunner 的 shutdown 生命周期、abort、dispose，并收集 SDK onError；Drone 的 `SessionEngine.close` 已使用该顺序。不得通过 process exit 全局账本自动删除 lease，也不能把 SDK 吞下的 shutdown handler 错误记为成功。复现与真实交接见 P5 shared-owner 机器回执。

### 只读旧 owner 不能在交接后用缓存覆盖新 journal

旧 Discovery Domain 可先只读缓存 JSON，再等另一个 owner 完成写入并释放 lease。此时仅靠新取到的 lease 不能证明内存快照仍新鲜。迁移中的旧 journal 端口使用真正 JsonStore 的 `writeChecked`、原始字节 SHA 与回读；版本变化时明确要求关闭重开。新 UI 接管也必须保留唯一既有 projectId，混合 ID 拒绝；不能取第一条或重新生成 ID 后覆盖历史。

### 容器 runs 根不能分别 canonicalize 后当成授权根

如果 `workspace/runs` 已是指向外部的 symlink，分别对 runs 和执行子目录做 realpath 再比较包含关系，会把两个外部路径错误接受为工作区内。容器 runner 现在固定 canonical workspace，逐级创建并检查 runs 路径，拒绝任一 symlink/non-directory 并回读真实路径；不能在 realpath 失败后退回字符串路径。回归验证顶层和嵌套 symlink 都不会创建外部文件或启动容器。
