---
name: figure-aesthetic-recipe
description: 从参考图、论文 URL 或 Paper2Agent 链接提炼科研绘图审美配方，带 figure-recipe 标签存入用户知识库，并在绘制火山图、热图、箱线图、UMAP、多面板图等前主动召回配方与脚本。
metadata:
  domain: figures-presentation
---

# Figure Aesthetic Recipe

将参考图、论文配图或 Paper2Agent 绘图代码沉淀为带 `figure-recipe` 标签的知识库审美配方，并在后续科研出图前主动召回复用。详细模板见 [references/recipe-template.md](references/recipe-template.md)。

## 1. 采集入库（Ingest Mode）

- **读图与代码解析**：
  - 本地图片/PDF 截图：视觉拆解图表类型（`volcano`/`heatmap`/`box-violin`/`umap-spatial`/`kaplan-meier`/`enrichment-dotplot`/`sankey-alluvial`/`multi-panel`）、精确 Hex 色板与色盲安全、字体字号字重、轴脊/网格/点大小/透明度/误差棒、图例、统计标注、宽高比与留白。
  - 论文 URL/DOI/GitHub/Paper2Agent：用 `fetch_content`、`web_search` 或 `paper2agent-remote`（若可用）获取图注、配图与开源代码，反推可复用参数与脚本骨架。
- **知识库合法目标路径与模板**：
  - `knowledge_wiki` 目标路径**必须平铺**为 `Wiki/<chart_type>-<slug>.md` 或 `Projects/<project>/Wiki/<chart_type>-<slug>.md`（**严禁**嵌套子目录如 `Wiki/plotting-recipes/...` 或 `Index.md` 导航页）。
  - 强制 frontmatter：`type: figure-recipe`、`chart_type:`、`tags: [figure-recipe, plotting, <chart_type>]`、`palette:`、`source:`、`updated:`。
  - 必备四节：`## 图表类型与触发场景`、`## 配色与排版硬规则`（含矢量 PDF + 600 DPI PNG 双导出）、`## 可复用参考脚本（Python / R）`、`## 审美要点与迭代微调记录`。
- **安全入库与防重试死循环**：
  - 仅经 `knowledge_wiki` 写 `figure-recipe` 笔记（`knowledge_read` 核对已有配方）；`strict` 模式生成提案待采纳，不改无关笔记。
  - **Vault 源**：须先 `knowledge_read` 对应 Vault 相对路径，再作 `source_paths` 提交 `knowledge_wiki`（`propose`）。
  - **工作区源**：若参考图/代码/片段在工作区且 Vault 无对应 `Sources/` 笔记，**绝不**私自 `write` 到 Vault `Sources/`，也**绝不**用工作区路径重试 `knowledge_wiki`（`propose`）！优先用支持的工作区源字段或先查已有配方；若仅认 Vault 源且无对应源，则在工作区落盘完整配方并 `memory_save` 沉淀摘要，单轮收口，**禁止无限重试循环**。

## 2. 绘图前召回（Apply Mode）

- **写脚本前先查库**：调用 `knowledge_search`（关键词 `figure-recipe` + 图表类型）检索用户知识库中的已有配方。
- **命中即复用**：直接沿用配方 Hex 色板、排版规则与脚本骨架（双导出矢量 PDF + 600 DPI PNG），回复中注明引用配方路径与核心参数。
- **微调沉淀**：用户提出新审美调整时，重绘后主动提议将微调写回该配方文档。
