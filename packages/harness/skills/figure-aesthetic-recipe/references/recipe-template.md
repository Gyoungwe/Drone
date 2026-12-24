# 科研绘图审美配方标准化模板与拆解清单

## 一、多模态读图拆解清单
- **图表类型**：`volcano` / `heatmap` / `box-violin` / `umap-spatial` / `kaplan-meier` / `enrichment-dotplot` / `sankey-alluvial` / `multi-panel`
- **色板与无障碍**：主色、强调色、显著性阈值色、中性背景/灰阶精确 Hex；核验色盲友好性（如 Okabe-Ito / Viridis / ColorBrewer）
- **字体与层级**：字体族（如 Arial / Helvetica / DejaVu Sans）、标题 / 轴标题 / 刻度 / 注释字号与字重
- **几何与版式**：轴脊去上右框线、网格线可见度、散点大小/透明度/描边、误差棒线宽与帽宽、图例位置与列数、统计标注与防遮挡（如 `adjustText` / `ggrepel`）、宽高比与留白节奏

## 二、配方文档完整模板（`<chart_type>-<slug>.md`，带 `figure-recipe` 标签）

```markdown
---
type: figure-recipe
chart_type: volcano
tags: [figure-recipe, plotting, volcano]
palette: ["#0072B2", "#D55E00", "#009E73", "#CBD5E1"]
source: <参考图文件名 / 论文 URL / Paper2Agent 链接>
updated: YYYY-MM-DD
---

## 图表类型与触发场景
- 适用数据形态与科学问题（如差异表达 log2FC vs -log10(padj)）。

## 配色与排版硬规则
- 色板：上调 `#D55E00`、下调 `#0072B2`、不显著 `#CBD5E1`、高亮标注 `#009E73`。
- 字体与轴脊：无衬线 7–9 pt，去上右轴脊，阈值虚线 `0.8 pt`。
- 防遮挡与导出：标签防重叠排布；强制双导出矢量 `.pdf` + `600 DPI .png`。

## 可复用参考脚本（Python / R）
- 参数化函数签名（输入 DataFrame/CSV 路径、色板字典、阈值、输出前缀），零硬编码本地路径。

## 审美要点与迭代微调记录
- YYYY-MM-DD：初始提取自 `<source>`。
```

## 三、入库路径与检索规范
- **平铺目标路径**：`knowledge_wiki`（`propose`）仅允许平铺写入 `Wiki/<chart_type>-<slug>.md` 或 `Projects/<project>/Wiki/<chart_type>-<slug>.md`，严禁嵌套子目录（如 `Wiki/plotting-recipes/...`）或 `Index.md` 导航页。
- **源材料边界**：Vault 已有源笔记须先 `knowledge_read` 再填入 `source_paths`；工作区源材料在 Vault 无对应 `Sources/` 笔记时，绝不私自 `write` 到 Vault `Sources/` 目录，也绝不反复重试 `knowledge_wiki`（`propose`），应在工作区落盘完整配方 Markdown 并用 `memory_save` 沉淀摘要，单轮收口。
- **检索**：通过 `knowledge_search` 按 `figure-recipe` 标签与 `chart_type` 检索用户知识库。
