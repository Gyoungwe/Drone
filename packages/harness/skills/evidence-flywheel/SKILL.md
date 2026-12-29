---
name: evidence-flywheel
description: 可复现分析的四步证据飞轮标准工作方案：冻结分析计划、确定性执行与证据胶囊捕获、基于路径参数的独立只读重放核验、复现通过后蒸馏可复用技能。
metadata:
  domain: data-compute
---

# Evidence Flywheel SOP

Use this four-step workflow for reproducible computational analyses that should produce verifiable evidence and optionally distill a reusable skill. Skip it for prose-only tasks without replayable evidence.

## 1. Freeze the analysis plan (`analysis`)

- Call `evidence_freeze_plan` before running analysis to lock groups, sample sizes, statistical tests, and parameters into `analysis-plan.json` and record `planSha256`.

## 2. Deterministic execution & evidence capture (`analysis`)

- **Adapter vs. controlled script**: Call `analysis_assess_readiness` and `analysis_run` **only** when a raw count matrix and sample sheet exist for a registered adapter. When performing deterministic verification or recalculation on derived result tables, run a controlled script directly (e.g., Python/R via `bash`) instead of forcing `differential-expression` against the adapter gate.
- Immediately call `evidence_capture` with `executionReceipt` to write `evidence-manifest.json`, `evidence-checkpoint.json`, `evidence-execution-receipt.json`, and `evidence-capsule.json` (plus `capsuleSha256`) into the run results directory.

## 3. Path-based independent review & replay (`review`)

- Pass **file path arguments** directly so each tool reads from disk inside the trusted workspace and verifies real byte SHA-256 digests:
  - `evidence_validate_analysis_plan` with `{ planPath }`
  - `evidence_validate_manifest` with `{ manifestPath }`
  - `evidence_validate_capsule` with `{ capsulePath }`
  - `evidence_verify_replay` with `{ checkpointPath, replayDir }`
- **Never** use `read` on multi-MB single-line capsule JSON files or copy large JSON payloads into context.
- Emit `bot_report` with `verdict: "pass"` only when every validation and replay check passes.

## 4. Skill distillation (`main`)

- **Only** after replay status is `reproduced` and `review` returns `verdict: "pass"`, call `studio_distill_skill` with `{ slug, description, capsuleSha256, replayVerified: true, reviewVerdict: "pass", steps }` in the main session to distill the verified workflow into a reusable skill.
