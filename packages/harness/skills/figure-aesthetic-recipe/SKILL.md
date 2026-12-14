---
name: figure-aesthetic-recipe
description: 从参考图、论文 URL 或 Paper2Agent 链接提炼科研绘图审美配方存入知识库 Plotting-Recipes/，并在绘制火山图、热图、箱线图、UMAP、多面板图等前主动召回配方与脚本。
metadata:
  domain: figures-presentation
---

# Figure Aesthetic Recipe

将参考图、论文配图或 Paper2Agent 绘图代码沉淀为 `Plotting-Recipes/` 审美配方，并在后续科研出图前主动召回复用。详细模板见 [references/recipe-template.md](references/recipe-template.md)。

## 1. 采集入库（Ingest Mode）

- **读图与代码解析**：
  - 本地图片/PDF 截图：视觉拆解图表类型（`volcano`/`heatmap`/`box-violin`/`umap-spatial`/`kaplan-meier`/`enrichment-dotplot`/`sankey-alluvial`/`multi-panel`）、精确 Hex 色板与色盲安全、字体字号字重、轴脊/网格/点大小/透明度/误差棒、图例、统计标注、宽高比与留白。
  - 论文 URL/DOI/GitHub/Paper2Agent：用 `fetch_content`、`web_search` 或 `paper2agent-remote`（若可用）获取图注、配图与开源代码，反推可复用参数与脚本骨架。
- **知识库路径与模板**：存入 `Plotting-Recipes/<chart_type>-<slug>.md` 并更新索引 `Plotting-Recipes/INDEX.md`。
  - 强制 YAML frontmatter：`type: figure-recipe`、`chart_type:`、`tags: [figure-recipe, plotting, <chart_type>]`、`palette:`、`source:`、`updated:`。
  - 必须包含四大节：`## 图表类型与触发场景`、`## 配色与排版硬规则`（含矢量 PDF + 600 DPI PNG 双导出约定）、`## 可复用参考脚本（Python / R）`、`## 审美要点与迭代微调记录`。
- **安全入库**：仅经 `knowledge_wiki` 写入 `Plotting-Recipes/`（配合 `knowledge_read` 核对已有配方）；`strict` 模式下生成提案待右栏采纳，绝不私自修改非配方笔记。

## 2. 绘图前召回（Apply Mode）

- **写脚本前先查库**：调用 `knowledge_search`（`figure-recipe` + 图表类型）或读 `Plotting-Recipes/INDEX.md`。
- **命中即复用**：直接沿用配方 Hex 色板、排版规则与脚本骨架（双导出矢量 PDF + 600 DPI PNG），回复中注明引用配方路径与核心参数。
- **微调沉淀**：用户提出新审美调整时，重绘后主动提议将微调写回该配方文档。
