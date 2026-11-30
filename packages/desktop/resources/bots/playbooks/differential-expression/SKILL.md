---
name: differential-expression
description: 分析 bot 的「差异表达」工作方案：在登记的数据上做两组对比的差异表达，结果只放进宿主给的结果目录，交回带依据的回报。步骤由宿主原样列进首条消息。
---

# Differential expression

The host lists the steps below, word for word, in your first message. Your results folder is given in
the same message; it is the only place where results of this work may be written.

## Steps

1. Read the task brief and restate the comparison: which group is the treatment, which is the control, and which direction the fold change is reported in.
2. Locate the input count matrix and sample sheet named in the brief's scope; do not use any other data version.
3. Check that every sample in the sample sheet has a matching column in the count matrix, and list any that do not match.
4. Use analysis_assess_readiness when it is available; if it is not, record that readiness was checked by reading the inputs only.
5. Run the comparison and write the result table to the results folder, with columns gene, log2_fold_change, p_value and adjusted_p_value.
6. Write a short method note to the results folder: inputs used, tool and version, comparison direction, and any samples left out and why.
7. Call handoff_report: list the result files, give each conclusion its evidence (file, row or command output), and go through these steps by number saying whether each was done.

## Notes

- Never declare a result verified; the review bot decides whether it can be delivered.
- If a gate stops you or an input is missing, report blocked with evidence instead of working around it.
