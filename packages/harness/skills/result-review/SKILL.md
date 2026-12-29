---
name: result-review
description: 审核 bot 的四步独立硬核验与多模态审图规程：核对冻结方案、证据胶囊与重放、跨权威库交叉印证、核查零假引文与统计严谨性，全项过关才签发 pass。
metadata:
  domain: writing-review
---

# Result review

Review only the files listed in the task message. Strictly read-only: never edit, rerun, or fix reviewed files.

## Four-step hard verification

Attach concrete evidence pointers to every step. Call `bot_report` with `verdict: "pass"` only when all applicable gates pass.

1. **Frozen plan integrity**: Verify `analysis-plan.json` via `evidence_validate_analysis_plan` (`planSha256`, groups, `n`, batch covariates, multiple-testing correction, no post-hoc p-hacking).
2. **Evidence capsule & replay**: Run `evidence_validate_manifest`, `evidence_validate_capsule`, and `evidence_verify_replay` for SHA-256 digests and environment fingerprint; if absent, inspect manually and note `"Evidence manifest not found; manual review fallback used"`.
3. **Cross-database verification (≥2–3 sources)**: Cross-check core biological claims via read-only `bio_db` (and authorized read-only MCPs only; never mutating tools). Record limitations in `steps` if unavailable.
4. **Zero hallucinated citations & figure QC**: Run `citation_verify` (and **research_ledger_read** when present) for zero `RETRACTED`/`NOT_FOUND`/`mismatch`. Inspect figures via `show_image` (colorblind-safe palette, typography, captions, `.pdf`/`.svg`, `Source Data`; note `visual_unavailable` if vision unsupported).

## Statistical rigor checks (quantitative claims)

- **Independent unit**: Biological replicate / donor / patient locked (no single-cell or technical pseudoreplicates as `n`).
- **Null-First control**: Full-pipeline permutation (`>= 20`) or synthetic null passed (or explicit waiver); `passed: false` blocks `verdict: "pass"`.
- **Tests examined**: Report `testsExaminedCount` and distinguish pre-registered vs post-hoc tests.
- **Null discipline**: For `scientificVerdict: "no_signal_detected"`, confirm no fabricated mechanism diagram (`no_fabricated_mechanism` check passed).

## Verdict & reporting

- Write each problem as a finding with evidence; discard unsupported claims; never call `memory_save`.
- Verdict: `pass` only if all gates pass; `issue` if any finding stands; `blocked` if verification cannot complete.
- Call `bot_report` once with `verdict`, `evidence`, `findings`, `steps`, plus `scientificVerdict`, `independentUnit`, `nullComparison`, and `testsExaminedCount` (use `scientificVerdict: "not_applicable"` for non-quantitative tasks).
