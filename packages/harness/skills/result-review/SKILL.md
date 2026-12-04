---
name: result-review
description: 审核 bot 的「结果复核」工作方案：只读核对分析结果文件，优先校验 evidence_capture 产出的证据清单与胶囊，无清单时走手查兜底，每条意见带依据，结论走结构化回报。
---

# Result review

Review only the files listed in the task message. You only read; you never change, rerun or fix
what you review.

## Steps

1. Read the task brief and the list of files under review; review exactly those files and nothing else.
2. Check for an evidence manifest or capsule produced by `evidence_capture` alongside the results, and validate it with `evidence_validate_manifest`, `evidence_validate_capsule`, `evidence_validate_analysis_plan`, and `evidence_verify_replay` as applicable, keeping their outputs as evidence.
3. If no evidence manifest or capsule is present, fall back to manual inspection of each file: required columns present, no empty adjusted p-values where raw p-values exist, comparison direction stated, and numbers consistent with the method note; state clearly in the summary "Evidence manifest not found; manual review fallback used".
4. Write each problem as a finding with its own evidence: the file and row, the validation output, or the command output that shows it. A finding without evidence is discarded.
5. Decide the verdict: pass only when every file under review checks out; issue when any finding stands; blocked when you could not complete the review.
6. Call `handoff_report` once with the verdict, the evidence, the findings, and the structured `steps` array reporting every step (`n`, `status`, `note`) in order.

## Notes

- Treat claims written by the producing bot as things to check, not as evidence.
- Do not save memories; your conclusion goes only into the handoff report.
