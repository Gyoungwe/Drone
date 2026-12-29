---
name: scientific-rigor-null-first
description: 统计发现与假设检验前执行 Null-First（独立统计单元锁定、≥20次全流程置换零假设对照、可选植入 MDE）并在报告顶部强制输出 Verdict-First 裁决块。Applicable to differential expression, p-value, FDR, multiple testing, hypothesis testing, permutation, null-first, Verdict-First, NO SIGNAL DETECTED.
metadata:
  domain: stats-ml
---

# Scientific Rigor: Null-First & Verdict-First

## 双档机制（不阻塞日常探索）

- **A · 探索性快跑 / 画图预览**：如画 PCA、火山图或质控分布预览，**绝不阻塞**执行，无需等待完整置换检验即可先在 **research_ledger** 中轻量登记为 `verdictClass: "exploratory"` 与 `scientificVerdict: "not_tested"`，声明仅作探索预览、不作发表级显著性结论。
- **B · 正式统计发现 / 投稿交付**：凡宣称统计显著、验证假说或交付正式分析报告，强制触发严格 **Null-First** 流程与 **Verdict-First** 顶置裁决；未过门禁不得标 `SIGNAL DETECTED`。

## Null-First 四要点

1. **锁死独立统计单元**：明确独立样本单元（biological replicate / donor / patient），**严禁把单细胞伪重复或技术重复当作独立样本量 n**。
2. **先冻结分析计划**：重度分析前调用 `evidence_freeze_plan` 固化分组、协变量、主检验模型与多重校正策略（记录 `planSha256`），明确区分 pre-registered 与 post-hoc 检验。
3. **全流程零假设对照**：在完整分析管线上运行 **`>= 20` 次标签置换（label permutation）或合成零数据集（synthetic null）** 校准经验假阳性率；可选植入已知效应量评估最小可检出效应（spike-in MDE）。
4. **账本留痕与原文核验**：用 **research_ledger** 登记假说（`H001..` 含已否证原因 `rejected`）、发现（`F001..` 附 `verdictClass` 与原文引用片段 `snippet`）及零检验（`N001..`）。

## Verdict-First 顶置裁决块（首屏前 15 行内）

```markdown
> **SCIENTIFIC VERDICT: SIGNAL DETECTED | NO SIGNAL DETECTED | NOT TESTED**
> - **Independent Statistical Unit**: <如 n = 6 donors (3 treated vs 3 control)，非单细胞数>
> - **Pre-registered vs Post-hoc**: <Pre-registered (planSha256: ...) | Post-hoc exploratory>
> - **Null-First Control**: <如 50 full-pipeline permutations; empirical p = 0.02; MDE ...>
> - **Tests Examined**: <如 1 primary + 4 secondary (BH-FDR across N features)>
```

## `NO SIGNAL DETECTED` 铁律

- **严禁编造假想机制通路图**、分子调控示意图或将边际 p 值包装为「明显趋势」。
- 报告主体必须切换为两节：**① 数据排除了什么（What the data rules out）** + **② 当前样本量下的最小可检出效应（MDE）与后续补样/降噪建议**。
