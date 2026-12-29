---
name: differential-expression
description: 分析 bot 的「差异表达」工作方案：在登记的数据上做两组对比的差异表达，通过 analysis_run 执行并生成证据清单，结果只放进宿主给的结果目录，交回带依据的结构化回报。
metadata:
  domain: single-cell-omics
---

# Differential expression

Follow the steps below in order. Your results folder is given in the task message; it is the only
place where results of this work may be written.

## Steps

1. Read the task brief and restate the comparison: which group is the treatment, which is the control, and which direction the fold change is reported in.
2. Locate the input count matrix and sample sheet named in the brief's scope; do not use any other data version.
3. Check that every sample in the sample sheet has a matching column in the count matrix, and list any that do not match.
4. Call `analysis_assess_readiness` on the inputs to verify adapter readiness; if a gate blocks, stop and report blocked with evidence.
5. Run the differential expression comparison with `analysis_run`, writing the result table (`gene`, `log2_fold_change`, `p_value`, `adjusted_p_value`) and method note into the results folder, and capture the evidence manifest/capsule with `evidence_capture`. Record the finding (with `scriptPaths` / `figurePaths` and a concise statistical summary) in **research_ledger**.
6. Verify the generated outputs and method note record the inputs used, adapter/tool version, comparison direction, and any excluded samples with reasons.
7. Call `bot_report` with the result files, evidence pointers (files, rows, manifests, or command outputs), and the structured `steps` array reporting every step (`n`, `status`, `note`) in order.

## Notes

- Never declare a result verified; the review bot decides whether it can be delivered.
- If a gate stops you or an input is missing, report blocked with evidence instead of working around it.
