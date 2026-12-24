import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import {
	type HarnessOverridePayload,
	type RsiApplyProposalInput,
	type RsiApplyResult,
	type RsiAuditReport,
	type RsiDismissProposalInput,
	type RsiDismissResult,
	type RsiProposalCard,
	scanSkillMarkdown,
} from "@gyoungwe/drone-contracts";
import { atomicWriteFileSync } from "@gyoungwe/drone-contracts/atomic-write";
import type { RsiOrchestratorDeps, RsiReviewCandidate } from "./rsi-audit-orchestrator";
import {
	appendLayaRegressionCases,
	assertSafeRsiPath,
	getAuditReport,
	readLayaRegressionCases,
	updateAuditReport,
} from "./rsi-audit-store";

export const RSI_MAX_SKILL_BYTES = 2048;
export const RSI_MAX_SKILL_DESCRIPTION_CHARS = 350;
const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

export class RsiAuditError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "RsiAuditError";
	}
}

const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function mergeScopeOverride(
	base: HarnessOverridePayload,
	patch: HarnessOverridePayload,
): HarnessOverridePayload {
	return {
		...base,
		...patch,
		...(patch.deliveryStyle ? { deliveryStyle: { ...base.deliveryStyle, ...patch.deliveryStyle } } : {}),
		...(patch.domainAliases ? { domainAliases: { ...base.domainAliases, ...patch.domainAliases } } : {}),
		...(patch.evaporation ? { evaporation: { ...base.evaporation, ...patch.evaporation } } : {}),
	};
}

export async function validateSkillDraft(
	draft: NonNullable<RsiReviewCandidate["skillDraft"]>,
	deps: RsiOrchestratorDeps,
): Promise<{ ok: true; expectedSha256: string } | { ok: false; reasons: string[] }> {
	const reasons: string[] = [];
	if (!SKILL_SLUG_RE.test(draft.slug)) reasons.push(`Invalid skill slug: ${draft.slug}`);
	if (Buffer.byteLength(draft.content, "utf8") > RSI_MAX_SKILL_BYTES) {
		reasons.push(`Skill content exceeds ${RSI_MAX_SKILL_BYTES} bytes`);
	}
	if (draft.description.length > RSI_MAX_SKILL_DESCRIPTION_CHARS) {
		reasons.push(`Skill description exceeds ${RSI_MAX_SKILL_DESCRIPTION_CHARS} chars`);
	}
	const scan = scanSkillMarkdown(draft.content, `rsi-draft:${draft.slug}`);
	if (scan.blocked) {
		reasons.push(`Skill static security scan blocked: ${scan.findings.map((f) => f.ruleId).join(", ")}`);
	}
	if (deps.verifySkillStatic) {
		const staticRes = await deps.verifySkillStatic(draft.content, draft.slug);
		if (!staticRes.ok) reasons.push(...staticRes.errors);
	}
	return reasons.length === 0
		? { ok: true, expectedSha256: sha256Hex(draft.content) }
		: { ok: false, reasons };
}

async function applyHarnessPatchProposal(
	deps: RsiOrchestratorDeps,
	report: RsiAuditReport,
	proposal: RsiProposalCard,
	input: RsiApplyProposalInput,
): Promise<RsiApplyResult> {
	const hp = proposal.harnessPatch;
	if (!hp) throw new RsiAuditError("INVALID_PROPOSAL", "Missing harnessPatch payload");
	const projectCwd = input.projectCwd ?? hp.projectCwd;
	const snapshot = await deps.getHarnessConfig(projectCwd);
	if (snapshot.effectiveHash !== hp.baseHash) {
		throw new RsiAuditError(
			"BASELINE_HASH_MISMATCH",
			`Harness config changed since audit (expected ${hp.baseHash}, actual ${snapshot.effectiveHash})`,
		);
	}
	const gate = await deps.evaluateHarnessPatch({
		baseGlobalOverride: snapshot.globalOverride,
		baseProjectOverride: snapshot.projectOverride,
		scope: hp.scope,
		patch: hp.patch,
		layer2Cases: readLayaRegressionCases(deps.agentDir),
		newFailureCases: [],
		requiresLayaEval: hp.requiresLayaEval,
		layaOnline: deps.layaOnline ? deps.layaOnline() : false,
	});
	if (
		gate.status !== "passed" &&
		!(gate.regressions === 0 && gate.reasons.every((r) => r.includes("fixed 0")))
	) {
		throw new RsiAuditError("REGRESSION_GATE_BLOCKED", gate.reasons.join("; "));
	}
	const baseLayer = hp.scope === "project" ? snapshot.projectOverride : snapshot.globalOverride;
	const saved = await deps.saveHarnessConfig({
		scope: hp.scope,
		projectCwd,
		override: mergeScopeOverride(baseLayer, hp.patch),
		summary: `RSI audit ${report.runId} proposal ${proposal.id}`,
	});
	return {
		applied: true,
		runId: report.runId,
		proposalId: proposal.id,
		kind: "harness_patch",
		effectiveHash: saved.effectiveHash,
	};
}

async function applySkillDraftProposal(
	deps: RsiOrchestratorDeps,
	report: RsiAuditReport,
	proposal: RsiProposalCard,
	input: RsiApplyProposalInput,
): Promise<RsiApplyResult> {
	const draft = proposal.skillDraft;
	if (!draft) throw new RsiAuditError("INVALID_PROPOSAL", "Missing skillDraft payload");
	const check = await validateSkillDraft(draft, deps);
	if (!check.ok) throw new RsiAuditError("SKILL_VALIDATION_FAILED", check.reasons.join("; "));
	if (
		check.expectedSha256 !== draft.expectedSha256 ||
		(input.expectedSha256 && input.expectedSha256 !== check.expectedSha256)
	) {
		throw new RsiAuditError("SHA256_MISMATCH", "Skill draft content digest mismatch");
	}
	const layer = input.targetLayer ?? draft.targetLayer ?? "global";
	const targetCwd = input.projectCwd ?? draft.projectCwd ?? deps.defaultCwd ?? "";
	if (layer === "project" && !targetCwd) {
		throw new RsiAuditError("INVALID_PARAMS", "projectCwd is required for project-layer skill installation");
	}
	const targetFile =
		layer === "project"
			? join(targetCwd, ".agents", "skills", draft.slug, "SKILL.md")
			: join(deps.agentDir, "skills", draft.slug, "SKILL.md");
	assertSafeRsiPath(targetFile, "file");
	if (fs.existsSync(targetFile) && input.overwriteExisting !== true) {
		throw new RsiAuditError(
			"SKILL_ALREADY_EXISTS",
			`Skill "${draft.slug}" already exists; explicit overwrite confirmation required`,
		);
	}
	fs.mkdirSync(dirname(targetFile), { recursive: true, mode: 0o700 });
	atomicWriteFileSync(targetFile, draft.content, { mkdir: false, mode: 0o600 });
	return {
		applied: true,
		runId: report.runId,
		proposalId: proposal.id,
		kind: "skill_draft",
		targetPath: targetFile,
	};
}

export async function applyRsiProposal(
	deps: RsiOrchestratorDeps,
	input: RsiApplyProposalInput,
): Promise<RsiApplyResult> {
	const report = getAuditReport(deps.agentDir, input.runId);
	if (!report) throw new RsiAuditError("NOT_FOUND", `Unknown RSI audit report: ${input.runId}`);
	const idx = report.proposals.findIndex((p) => p.id === input.proposalId);
	const proposal = idx >= 0 ? report.proposals[idx] : undefined;
	if (!proposal) throw new RsiAuditError("NOT_FOUND", `Unknown proposal: ${input.proposalId}`);
	if (proposal.status !== "pending") {
		throw new RsiAuditError("ALREADY_RESOLVED", `Proposal ${proposal.id} is already ${proposal.status}`);
	}

	const projectRoots = deps.projectRoots ?? (input.projectCwd ? [input.projectCwd] : []);
	let result: RsiApplyResult;
	if (proposal.kind === "harness_patch") {
		result = await applyHarnessPatchProposal(deps, report, proposal, input);
	} else if (proposal.kind === "skill_draft") {
		result = await applySkillDraftProposal(deps, report, proposal, input);
	} else if (proposal.kind === "laya_regression" && proposal.layaRegression) {
		const appended = appendLayaRegressionCases(
			deps.agentDir,
			report.runId,
			proposal.layaRegression.cases,
			projectRoots,
		);
		result = {
			applied: true,
			runId: report.runId,
			proposalId: proposal.id,
			kind: "laya_regression",
			targetPath: appended.targetPath,
			appendedCases: appended.appendedCount,
		};
	} else {
		throw new RsiAuditError("INVALID_PROPOSAL", "Missing proposal payload");
	}

	updateAuditReport(deps.agentDir, {
		...report,
		proposals: report.proposals.map((p, i) =>
			i === idx ? { ...p, status: "applied" as const, appliedAt: new Date().toISOString() } : p,
		),
	});
	return result;
}

export function dismissRsiProposal(agentDir: string, input: RsiDismissProposalInput): RsiDismissResult {
	const report = getAuditReport(agentDir, input.runId);
	if (!report) throw new RsiAuditError("NOT_FOUND", `Unknown RSI audit report: ${input.runId}`);
	const idx = report.proposals.findIndex((p) => p.id === input.proposalId);
	const proposal = idx >= 0 ? report.proposals[idx] : undefined;
	if (!proposal) throw new RsiAuditError("NOT_FOUND", `Unknown proposal: ${input.proposalId}`);
	if (proposal.status !== "pending") {
		throw new RsiAuditError("ALREADY_RESOLVED", `Proposal ${proposal.id} is already ${proposal.status}`);
	}
	updateAuditReport(agentDir, {
		...report,
		proposals: report.proposals.map((p, i) =>
			i === idx ? { ...p, status: "dismissed" as const, dismissedAt: new Date().toISOString() } : p,
		),
	});
	return { dismissed: true, runId: report.runId, proposalId: proposal.id };
}
