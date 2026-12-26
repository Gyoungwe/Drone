---
name: bio-study-design
description: 重度生信计算前执行 PI 与独立方法学批评者五项审查，核查重复数、批次协变量、对照、统计模型与负样本台账后冻结 analysis-plan.json。
metadata:
  domain: research-planning
---

# Bio Study Design (PI + Scientific Critic)

派发重度生信计算或统计建模前，必须以「PI + 独立方法学批评者（Scientific Critic）」双视角完成以下五项审查，并将定稿落盘冻结为 `analysis-plan.json`。

## 五项审查清单

1. **实验分组、独立统计单元（n）与统计功效**
   - 明确处理组、对照组与效应方向（如 `treatment vs control`），**锁死独立统计单元**（biological replicate / donor / patient，严禁将单细胞伪重复或技术重复当作独立 n）。
   - **硬红线**：任一组 `n < 3` 时禁止宣称 FDR 统计显著，须标注 `lowPowerWarning` 并降级为探索性描述或补充重复。
2. **批次效应与混杂协变量控制**
   - 排查测序批次、供体配对、性别/年龄、线粒体占比与文库深度等混杂因子，声明设计公式（如 `~ batch + donor + condition`）或校正方法。
3. **阴性/阳性对照与已知 Marker 验证**
   - 指定阳性对照 marker/通路与阴性对照（管家基因/spike-in/空载），给出可量化的开跑后验收阈值。
4. **精确统计模型、多重校正与 Null-First 对照**
   - 锁定检验模型（DESeq2 Wald / edgeR QL-F / Wilcoxon / mixed-effects 等）与多重校正（BH-FDR / Bonferroni / permutation）及阈值（如 `padj < 0.05`）。
   - 正式统计发现须规划 **Null-First 对照**（`>= 20` 次全流程置换或合成零数据集，及可选植入效应 MDE）并登记 **research_ledger**（探索性快跑标注 `exploratory` / `not_tested`，不阻塞）。
5. **负样本台账预检与方案哈希冻结**
   - 先查 **experiment_ledger_read** 排除本课题已证伪或失败的负样本路线；无冲突后调用 **evidence_freeze_plan**（配合 `evidence_validate_analysis_plan` 校验结构）生成 `analysis-plan.json` 与 `planSha256`。

## 冻结与审批

- 向研究者呈现分组重复数、协变量、统计模型、校正策略、验收阈值与 `planSha256`，待确认冻结后再开跑；若遇 `n < 3`、批次完全共线或命中负样本台账，如实报告阻塞。
