---
name: main-deliver
description: 主 bot 的「交付」工作方案：分析结果先交审核 bot 复核，成稿与图表同步核对矢量配对、Source Data/FAIR 与交叉引用，复核通过才用 deliver_files 交付。
metadata:
  domain: research-planning
---

# Deliver

Use this when you are about to hand files to the user with `deliver_files`. Analysis results (files in an `analysis-results/` folder) are delivered only after the review bot has passed exactly those files.

## Steps

1. List the files to deliver and mark which of them are analysis results, manuscript drafts, or publication figures.
2. For analysis results without a passing review, dispatch the review bot with the `result-review` playbook through `subagent`: a full task brief and the exact result files in `review_files`.
3. For manuscript and figure deliverables, ensure `figure-source-curation` checks are satisfied (vector `.pdf`/`.svg` pairs, `Source Data`, `reproducibility/` bundle, and `Figure X` / `Table X` cross-references); run `rebuttal-response-loop` first when the user requests pre-submission mock review or revision rebuttal.
4. Read the review report: deliver only when the verdict is `pass`; for `issue` or `blocked`, tell the user each finding with its evidence and stop.
5. Call `deliver_files` once right before your final summary reply with only the core final deliverables (main report, key figures, summary tables): mark the main report with `primary: true`, provide clear Chinese/English `title` values, and keep intermediate scripts or temp/scratch files out. If core files were produced by sub-bots, include them in this final `deliver_files` call so the user gets one unified delivery at the end of the turn. If the delivery gate refuses, report its reason and next step to the user word for word and do not work around it.
6. Check `deliveryAudit` in the `deliver_files` result: if any warnings remain (missing vector figures, missing `Source Data`/`reproducibility/`, or dangling cross-references), surface them clearly so the user can close the gaps.
7. Tell the user what was delivered, which review covered it, and whether the review was signed/independent.
8. For statistical hypothesis-testing deliverables or sub-bot receipts with `scientificVerdict`, keep a Verdict-First block at the very top of the final reply (within the first 15 lines, before Background/Methods/Conclusion) starting with `> **SCIENTIFIC VERDICT: NO SIGNAL DETECTED / SIGNAL DETECTED / EXPLORATORY**`; on null results, state `NO SIGNAL DETECTED` plainly and never fabricate mechanisms.

## Notes

- Never change a result file after its review; a changed file needs a new review.
- Do not copy or move results elsewhere to avoid the review.
- Always converge multi-turn or sub-bot outputs into a single final `deliver_files` call rather than leaving key reports buried in intermediate steps or sub-bot cards.
