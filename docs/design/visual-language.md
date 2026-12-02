# Drone 视觉语言 · Quiet Monochrome Research Workbench (v2)

负责人定稿（2026-12-02）。启动动画是这套语言的第一块落地，见 [splash.md](splash.md)；
已做组件的接口见 [`v2/INTERFACES.md`](../../packages/desktop/src/renderer/src/v2/INTERFACES.md)。**重写任何界面前先读本页与 Part IV 自检清单。**

## Part I · 设计基因（5 项）

1. **去框化与细线秩序（Zero Box-in-Box）**：不加多余卡片外框、胶囊底色与厚重阴影。用 `1px` 细线
   （`--color-border` / `--color-border-strong`）、垂直引线与 `4px` 倍数留白建立层级；单个百分比或状态
   指标无框居中或右对齐，避免文案变化引起容器尺寸抖动。
2. **自然植物线描（Botanical Line-Art）**：草坪、阔叶乔木、针叶松、多面体石块、蒲公英、野花露珠、
   抽芽嫩枝、成熟麦穗、天文太阳，以 `1px` 细线插画作为「生命科学研究周期」的统一隐喻，替代几何加载圈与通用插画。
3. **克制的多层流光（Restrained Luminous Stream）**：底色保持单色纸墨（亮）/ 午夜石板（暗）；只在
   「正在推进的边界」叠加细长流光（亮：翠绿 → 琥珀；暗：青蓝 → 暖金），视线自然聚焦当前进度。
4. **昆虫编队角色（Insect Squadron）**：5 位内置助手统一扁平线描与配色——蜜蜂·主助手、蜻蜓·文献、
   独角仙·分析、螳螂·审核、蚂蚁·知识，辅以细线伴飞，强化「多 Agent 协同巡航」心智。
5. **出版物级字标与平实叙事（Editorial Typography & Plain Research Voice）**：标题对称细线锁字、
   紧字距无衬线；数字一律 `tabular-nums`；文案去工程黑话，用「进行态 → 完成态」的具象科研表达。

## Token（`styles/drone-tokens.css`）

基础色仍在 `globals.css`（体积冻结，不再加行）；扩展项统一放 `drone-tokens.css`，由 `main.tsx` 引入：

| Token | 亮 | 暗 | 用途 |
|---|---|---|---|
| `--color-stream-tail` | `rgba(5,150,105,0)` | `rgba(98,215,193,0)` | 流光尾迹渐隐起点 |
| `--color-stream-mid` | `#10B981` | `#38BDF8` | 流光中段、伴随微粒 |
| `--color-stream-head` | `#F59E0B` | `#FCD34D` | 流光前端光晕、光珠描边 |
| `--color-stream-core` | `#FFFBEB` | `#FFFFFF` | 亮芯与光珠中心 |
| `--color-stream-halo` | `rgba(245,158,11,.38)` | `rgba(252,211,77,.42)` | 前端光晕 |
| `--color-sun-stroke` / `--color-sun-glow` | `#D97706` / 10% | `#FCD34D` / 16% | 天文太阳 |
| `--ease-editorial` | `cubic-bezier(0.16,1,0.3,1)` | 同 | 页面淡入、抽屉、浮层、启动层退出 |
| `--ease-growth` | `cubic-bezier(0.34,1.56,0.64,1)` | 同 | 仅完成态的轻微弹性、徽章点亮、星芒 |

昆虫色板（插画专用常量，`splash/draw-squadron.ts` 的 `INSECT_COLORS`）：蜜蜂 `#FDE68A/#78350F`、
蜻蜓 `#BAE6FD/#0C4A6E`、独角仙 `#C7D2FE/#312E81`、螳螂 `#A7F3D0/#065F46`、蚂蚁 `#FDBA74/#7C2D12`。

**字体**：无衬线 UI 文本；等宽只给命令、路径、百分比与微标；主页时钟与问候沿用衬线（Noto Serif SC）。

## Part III · 后续重写的风格延续

| 模块 | 组件 | 落地方案 |
|---|---|---|
| 新任务首页与早报 | `chat/EmptyState.tsx`、`chat/WordmarkConstruct.tsx`、`catchup/CatchUpCard.tsx` | 复用 `WordmarkLockup` 的 `compact`（字标 24–28px，保留对称细线与状态点）；输入框上方或底部可用一条极淡静态 `1px` 起伏草坪线收尾；早报去嵌套外框，条目用水平 `1px` 细线分隔，左侧配对应昆虫微缩图标。 |
| 长任务进度与工具调用 | `chat/ProcessBlock.tsx`、`chat/ToolCallCard.tsx`、`chat/DeliveryCards.tsx` | 弃用粗灰进度条与转圈；用 `2px` 行内流光细线 `HorizonProgressLine`（`--color-stream-mid → head`）；阶段文案「进行态 → 完成态」（如「正在比对参考基因组 → 比对完成，覆盖度达标」），完成后左侧点亮翠绿圆点。 |
| Bot 编队与交接 | `bots/BotsView.tsx`、`bots/BotRoster.tsx`、`bots/insect-art.tsx`、`bots/HandoffCard.tsx` | `insect-art.tsx` 统一为本轮线描与色板；交接卡与依据之间用 `1px` 垂直细引线（虚线待确认、实线已核验）串联，减少框套框。 |
| 知识库与辑录台审核 | `knowledge/KnowledgeView.tsx`、`diff/DiffFileCard.tsx`、`panel/ContextPanel.tsx` | 空状态用植物线描：空知识库=蒲公英，待整理=抽芽嫩枝，全部通过=麦穗+星芒；索引进度复用 `HorizonProgressLine` + 无边框等宽百分比。 |
| 算力监控与日程 | `panel/ComputePane.tsx`、`schedule/ScheduleView.tsx` | 远程作业状态用流光细线脉冲；CPU/内存/磁盘用无框 `1px` 刻度条 + 等宽数字，禁用彩虹仪表盘与粗圆环；空闲的定时巡航用昆虫微标 + 虚线引线。 |
| 关于与版本更新 | `settings/AboutPanel.tsx` | 顶部复用 `WordmarkLockup` 与静止的太阳 / 地平线纹样。 |

### 共享原语（`components/ui/`）

1. `WordmarkLockup.tsx` — **已实现**（`size="hero" | "compact"`，`status` 状态点）。
2. `HorizonProgressLine.tsx` — 待建（首页的静止草坪已由 `MeadowLine.tsx` 复用启动动画草坪实现）：`variant="flat" | "rolling"`、`progress?`、`indeterminate?`；
   复用 `components/shell/splash/` 的地平线几何与流光绘制，不复制算法。
3. `BotanicalIllustration.tsx` — 待建：`kind="dandelion" | "wildflower" | "twig" | "wheat" | "meadow-sun"`、
   `grown?`；复用 `splash/draw-milestones.ts` / `draw-scenery.ts` 的线描。

## Part IV · 防走偏自检清单

- [ ] **零冗余外框**：单个百分比、状态标签、单行提示没有多余边框卡片（无尺寸抖动、无框套框）？
- [ ] **零遮挡排布**：注释文字、引线、微标与图形 / 植物 / 数据主体清晰分离？
- [ ] **双主题原生**：表面、细线、文字、流光全部经语义 Token（`bg-canvas` / `text-ink` / `--color-stream-*`），没有写死明暗色值？
- [ ] **不做蓝底 SaaS 与科幻霓虹**：主按钮亮色纯黑 `#0A0A0A`、暗色反色 `#EDF5FF`；不用 `#2563EB` 实心按钮、重阴影或发光特效？
- [ ] **科研自然语境**：平实中文生命科学表述，没有 `INIT_CORPUS`、`SYNCING_NODES` 之类工程黑话？
- [ ] **同类 UI 同一模板**：先查 [`v2/INTERFACES.md`](../../packages/desktop/src/renderer/src/v2/INTERFACES.md) 有没有现成接口，没有再新建并登记。
