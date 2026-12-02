# 启动动画定稿规范 · DroneSplashOverlay

负责人定稿（2026-12-02），视觉语言见 [visual-language.md](visual-language.md)。新旧外壳共用。

## 1. 代码位置

| 文件 | 职责 |
|---|---|
| `renderer/src/components/shell/SplashHost.tsx` | 挂在 React 根旁（`main.tsx`）；决定播不播、完整还是极速；点击 / Esc 跳过；播完卸载 |
| `renderer/src/components/shell/DroneSplashOverlay.tsx` | 画面：品牌锁字 · 地平线画布 · 百分比读数；画布尺寸、主题切换与时间轴接线 |
| `renderer/src/components/shell/splash/scene.ts` | 地平线几何、地标 / 草坪 / 编队配置（纯函数） |
| `splash/draw-scenery.ts`、`draw-horizon.ts`、`draw-milestones.ts`、`draw-squadron.ts` | 太阳与草坪剪影、流光进度、四个地标与引线注释、昆虫编队 |
| `splash/timeline.ts` | 计时 / 真实进度 / 跳过 → 停留 → 淡出 → 完成（纯逻辑，可测） |
| `splash/palette.ts` | 运行时从 CSS Token 取色（`globals.css` + `styles/drone-tokens.css`） |
| `renderer/src/splash.ts` | 播放策略：设置开关、本次运行只播一次、按版本选完整 / 极速 |
| `components/ui/WordmarkLockup.tsx` | 品牌锁字共享原语 |

文案在 `i18n/sections/home.{zh,en}.ts` 的 `home.splash`（中英同步）。

## 2. 布局

`fixed inset-x-0 bottom-0 z-50`，`SplashHost` 传 `insetTopPx=40` 保留顶部标签栏 / V2 拖动条（窗口仍可拖动），
三段式纵向排布（4px 网格）：

| 区域 | 规格 |
|---|---|
| 顶部品牌锁字 | `pt-6` 居中；等宽微标 `DRONE DESKTOP · WORKBENCH`（11/16）+ 6px 状态点（播放中 `--color-accent`，100% 转 `--color-ok`）；字标 `Drone`（44/48，semibold，字距 −0.03em）；左右各一条 44×1px `--color-border-strong` 细线锁定副标题（13/20） |
| 中央地平线画布 | `flex-1`，`min-h-[270px]`；全宽 High-DPI Canvas（DPR 上限 2） |
| 底部读数 | `pb-5` 居中无边框；等宽百分比（12/18，`tabular-nums`），100% 时由淡墨转主墨 |

## 3. 画面元素

- **地平线**：`y(t) = 0.70H − A(0.68 sin(1.85πt − 0.35) + 0.32 sin(3.7πt + 0.9))`，`A = clamp(0.055H, 11, 18)`；
  另有一条虚线远山。
- **重合进度条**：与地平线完全重合。未经过段 1.6px `--color-border-strong`；经过段 2.2px `--color-ink`，
  叠三层流光（10px 柔光晕 + 4.2px 主流光 + 1.6px 高光芯）、脉冲光珠与 8 颗上升微粒。
- **草坪**：128 株细线草叶（领航经过 ±0.08 内拂风摆动）+ 10 处剪影（乔木、松、石块、三叶草、蘑菇），
  经过后由淡墨点亮为主墨与翠绿。
- **天文太阳**：`x = 0.86W`，`y = 0.22H − 8p`，同心细环 + 缓慢旋转的 12 道光芒。
- **四个地标**（经过瞬间 easeOutBack 拔高，线宽按 `scale^-0.65` 补偿）：

| t | 元素 | 进行态 | 完成态 | 生长细节 |
|---|---|---|---|---|
| 0.16 | 蒲公英 | 正在搜索文献 | 找到了合适文献 | ×2.45，基生叶展开，6 颗冠毛种子向右上飘散 |
| 0.40 | 野花与露珠 | 正在分析数据 | 分析结果很完美 | ×2.50，茎叶生长、6 瓣舒展，花心转蓝 + 星芒 |
| 0.64 | 抽芽嫩枝 | 正在撰写与修改 | 文章写得很顺利 | ×2.50，5 片新叶舒展并转翠绿 |
| 0.86 | 成熟麦穗 | 正在回复 Nature 接收意见 | Nature 已经见刊 | ×2.55，麦粒转暖金、伸出麦芒，顶部星芒 |

- **引线注释**：文案在地平线下同一基线（`min(H − 18, baseY + 46)`），1px 垂直引线连接刻度（未到虚线、
  经过实线），完成态左侧点亮 2.5px 翠绿圆点。
- **昆虫编队**：蜜蜂领航（Δt 0）、蜻蜓 −0.042、独角仙 −0.076、螳螂 −0.114、蚂蚁 −0.148，
  4 只细线伴飞与渐变闪烁流线，机头对齐地平线切线。

## 4. 时序与播放策略

| 模式 | 巡航 | 100% 停留 | 淡出 | 何时 |
|---|---|---|---|---|
| 完整（默认） | 3600ms | 480ms | 450ms `--ease-editorial` | 首次安装、版本更新后（`drone.splash.seenVersion` 与当前版本不同） |
| 极速 `fast` | 1500ms | 240ms | 450ms | 其余启动 |
| 真实进度 | 跟随 `externalProgress`（0.14 阻尼） | 同上 | 450ms | 接口已留，宿主暂未接线 |
| 减弱动态 | 450ms | 240ms | 450ms | `prefers-reduced-motion: reduce` |

- 设置 → 外观「启动开屏动画」关闭后不播；同一次运行只播一次（刷新不重播）；点击或 Esc 跳过（不停留，直接淡出）。
- 版本号由 `electron.vite.config.ts` 在构建时注入 `import.meta.env.DRONE_VERSION`。
- 动画只盖住界面，不阻塞启动：外壳在下面照常加载。窗口不可见时浏览器暂停逐帧回调，
  可见后接着播（计时模式按真实时间推进，可能直接到 100% 再淡出）。
