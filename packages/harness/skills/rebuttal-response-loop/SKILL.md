---
name: rebuttal-response-loop
description: 投稿前模拟同行评审与返修闭环规程：派 review 螳螂模拟 2–3 名审稿人提 Major/Minor 意见，拆单派 analysis 甲虫补跑对照并复核，最终生成逐点回复信 Response_to_Reviewers.md 与修订说明。
metadata:
  domain: writing-review
---

# Rebuttal & mock peer-review loop

Use this playbook for pre-submission self-review or journal revision rounds. Keep every follow-up claim grounded in verified analysis capsules or verified literature.

## Steps

1. **Dispatch mock peer review**: Use `subagent` to dispatch the `review` bot with the manuscript, figures, tables, and target journal scope. Instruct it to simulate 2–3 independent reviewers (at minimum one Methodology/Statistics reviewer and one Domain Biology reviewer) and return numbered **Major** and **Minor** comments with exact section, figure, or table pointers.
2. **Triage comments into action tracks**: Split every numbered comment into:
   - **Computational follow-up**: new controls, sensitivity analyses, alternative normalizations, or extra validation plots.
   - **Literature or text clarification**: framing, limitations, citation additions (verified via `citation_verify`), or method wording edits.
3. **Run isolated follow-up analyses & re-verify**: For computational follow-ups, dispatch the `analysis` bot via `subagent` into a fresh `analysis-results/` run directory so original outputs stay untouched and new evidence capsules are captured. Route every new result file to the `review` bot (`result-review`) and require a signed `bot_report` with `verdict: "pass"` before citing it.
4. **Draft `Response_to_Reviewers.md` & revision log**: Compile a structured point-by-point response containing, for each comment: (a) verbatim reviewer comment, (b) concise author response, (c) exact manuscript/figure/table revision diff or section pointer, and (d) capsule Run ID or verified DOI evidence. Export to Word via the `docx` skill when requested.
5. **Deliver revised bundle**: Run `figure-source-curation` if figures or tables changed, then deliver the revised manuscript, updated figures, and `Response_to_Reviewers.md` with `deliver_files`.

## Guardrails

- **Zero fabricated follow-up data**: Never invent numbers, cherry-pick subsets, or hide null follow-up results.
- If a requested experiment cannot be run with existing data, state the limitation transparently, report what sensitivity check was performed instead, and revise the manuscript scope accordingly.
