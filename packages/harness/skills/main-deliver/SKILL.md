---
name: main-deliver
description: 主 bot 的「交付」工作方案：分析结果先交审核 bot 复核，复核通过才用 deliver_files 交付；不通过就把意见和依据告诉用户。
---

# Deliver

Use this when you are about to hand files to the user with `deliver_files`. Analysis results (files
in an analysis results folder) are delivered only after the review bot has passed exactly those
files.

## Steps

1. List the files to deliver and mark which of them are analysis results.
2. For analysis results without a passing review, dispatch the review bot with the `result-review` playbook through `subagent`: a full task brief, and the result files in `review_files`.
3. Read the review report: deliver only when the verdict is pass; for issue or blocked, tell the user each finding with its evidence and stop.
4. Call `deliver_files` with the files; if the delivery gate refuses, report its reason and next step to the user word for word and do not work around it.
5. Tell the user what was delivered, which review covered it, and whether the review was signed/independent.

## Notes

- Never change a result file after its review; a changed file needs a new review.
- Do not copy or move results elsewhere to avoid the review.
