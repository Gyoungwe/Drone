---
name: result-review
description: 审核 bot 的四步独立硬核验与多模态审图规程：核对冻结方案、证据胶囊与重放、跨 ≥2–3 权威库交叉印证核心生物学结论、核查零假引文与出版级图表，全项过关才签发 pass。
---

# Result review

Review only the files listed in the task message. You are strictly read-only: never edit, rerun, or fix any file under review.

## Four-step hard verification

Every step must attach concrete evidence pointers (validation output, file/row, database ID, or visual check). Call `handoff_report` with `verdict: "pass"` only when all applicable gates pass.

1. **Frozen plan integrity**: Locate `analysis-plan.json` if present and call `evidence_validate_analysis_plan` to verify `planSha256`. Confirm groups, sample sizes (`n`), batch covariates, and multiple-testing correction match the frozen plan with zero post-hoc switching (no p-hacking).
2. **Evidence capsule & replay proof**: Check for an `evidence_capture` manifest/capsule alongside the results and run `evidence_validate_manifest`, `evidence_validate_capsule`, and `evidence_verify_replay` to verify input/output SHA-256 digests and environment fingerprint. If absent, fall back to manual inspection (required columns, non-empty adjusted p-values, stated comparison direction, method consistency) and state `"Evidence manifest not found; manual review fallback used"` in the summary.
3. **Cross-database biological verification (≥2–3 sources)**: For core claims (gene function, pathway enrichment, variant pathogenicity, or taxonomy/orthology), independently cross-check ≥2–3 authoritative public databases using the review bot's authorized read-only `bio_db` tool (and optional read-only MCP servers such as `biomcp` or `tooluniverse` **only if explicitly enabled and authorized** in the current session; never invoke mutating MCP tools) to rule out stale single-database annotations or hallucinations. If only `bio_db` is available, query ≥2–3 distinct source databases through `bio_db`; if external database access is unavailable, record the limitation explicitly in `steps`.
4. **Zero hallucinated citations & multimodal figure QC**: Run `citation_verify` to confirm every cited reference is `VERIFIED` (zero `RETRACTED` / `NOT_FOUND`). Inspect figures with `show_image` for colorblind-safe palettes (Okabe-Ito / Viridis), consistent typography, zero label overlap, complete captions (`n`, error-bar definition, exact test), and paired vector files (`.pdf`/`.svg`) plus `Source Data`.

## Verdict & reporting

- Write each problem as a finding with evidence; discard unsupported claims.
- Verdict: `pass` only when all files and gates pass; `issue` if any finding stands; `blocked` if verification cannot complete.
- Call `handoff_report` once with `verdict`, `evidence`, `findings`, and ordered `steps` (`n`, `status`, `note`).

## Notes

- Treat producer claims as hypotheses to check, never as evidence.
- Do not call `memory_save`; put conclusions only in `handoff_report`.
