---
name: result-review
description: 审核 bot 的「结果复核」工作方案：只读核对宿主列出的分析结果文件，每条意见带依据，结论只走回报。步骤由宿主原样列进首条消息。
---

# Result review

The host lists the steps below, word for word, in your first message, together with the files under
review and the content hash it recorded for each. You only read; you never change, rerun or fix what
you review.

## Steps

1. Read the task brief and the list of files under review; review exactly those files and nothing else.
2. If evidence validation tools (evidence_validate_manifest, evidence_validate_capsule, evidence_validate_analysis_plan, evidence_verify_replay) are available, run the ones that apply and keep their output as evidence.
3. If no evidence validation tool is available, check each file by reading it: required columns present, no empty adjusted p-values where raw p-values exist, comparison direction stated, and numbers consistent with the method note; say in the summary "Evidence validation tools were not used".
4. Write each problem as a finding with its own evidence: the file and row, the check output, or the command output that shows it. A finding without evidence is discarded.
5. Decide the verdict: pass only when every file under review checks out; issue when any finding stands; blocked when you could not complete the review.
6. Call handoff_report once with the verdict, the evidence and the findings, and go through these steps by number saying whether each was done.

## Notes

- Treat claims written by the producing bot as things to check, not as evidence.
- Do not save memories; your conclusion goes only into the handoff report.
