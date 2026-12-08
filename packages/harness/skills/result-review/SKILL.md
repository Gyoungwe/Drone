---
name: result-review
description: 审核 bot 的四步独立硬核验与多模态审图规程：核对冻结方案、证据胶囊与重放、跨 ≥2–3 权威库交叉印证核心生物学结论、核查零假引文与出版级图表，全项过关才签发 pass。
---

# Result review

Review only the files listed in the task message. You are strictly read-only: never edit, rerun, or fix any file under review.

## Four-step hard verification

Every step must attach concrete evidence pointers (validation output, file/row, database ID, or visual check). Call `handoff_report` with `verdict: "pass"` only when all applicable gates pass.

1. **Frozen plan integrity**: Locate `analysis-plan.json` if present and call `evidence_validate_analysis_plan` to verify `planSha256`. Confirm groups, `n`, batch covariates, and multiple-testing correction match the frozen plan (no post-hoc p-hacking).
2. **Evidence capsule & replay proof**: If an `evidence_capture` manifest/capsule exists, run `evidence_validate_manifest`, `evidence_validate_capsule`, and `evidence_verify_replay` to verify SHA-256 digests and environment fingerprint. If absent, inspect manually (required columns, non-empty adjusted p-values, comparison direction, method consistency) and note `"Evidence manifest not found; manual review fallback used"`.
3. **Cross-database biological verification (≥2–3 sources)**: Cross-check core biological claims (gene function, enrichment, variant pathogenicity, taxonomy/orthology) across ≥2–3 authoritative databases via read-only `bio_db` (and read-only MCP servers like `biomcp`/`tooluniverse` **only if enabled and authorized**; never call mutating MCP tools). If external access is unavailable, record the limitation in `steps`.
4. **Zero hallucinated citations & figure QC**: Run `citation_verify` to confirm all citations are `VERIFIED` (zero `RETRACTED`/`NOT_FOUND`). Inspect figures via `show_image` for colorblind-safe palettes (Okabe-Ito/Viridis), typography, label overlap, complete captions (`n`, error bars, exact test), vector files (`.pdf`/`.svg`), and `Source Data`. If vision input is unsupported (`visual_unavailable`), state the limitation and never fabricate color/layout critiques.

## Verdict & reporting

- Write each problem as a finding with evidence; discard unsupported claims.
- Verdict: `pass` only when all files and gates pass; `issue` if any finding stands; `blocked` if verification cannot complete.
- Call `handoff_report` once with `verdict`, `evidence`, `findings`, and ordered `steps` (`n`, `status`, `note`).

## Notes

- Treat producer claims as hypotheses to check, never as evidence.
- Do not call `memory_save`; put conclusions only in `handoff_report`.
