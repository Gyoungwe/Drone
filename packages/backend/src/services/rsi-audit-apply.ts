import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
	type HarnessOverridePayload,
	type RsiApplyProposalInput,
	type RsiApplyResult,
	type RsiAuditReport,
	type RsiDismissProposalInput,
	type RsiDismissResult,
	type RsiEvidencePointer,
	type RsiProposalCard,
	scanSkillMarkdown,
} from "@gyoungwe/drone-contracts";
import { atomicWriteFileSync } from "@gyoungwe/drone-contracts/atomic-write";
import type { RsiOrchestratorDeps, RsiReviewCandidate } from "./rsi-audit-orchestrator";
import { lstatSafe, RSI_MAX_ERROR_CHARS, realpathNativeSafe, scrubRsiText } from "./rsi-audit-scrub";
import {
	appendLayaRegressionCases,
	assertContainedInRoot,
	assertSafeRsiPath,
	ensurePrivateDirTree,
	getAuditReport,
	readLayaRegressionCases,
	updateAuditReport,
} from "./rsi-audit-store";

export const RSI_MAX_SKILL_BYTES = 2048;
export const RSI_MAX_SKILL_DESCRIPTION_CHARS = 350;
const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const WINDOWS_RESERVED_SLUG_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

export function scrubEvidence(
	list: readonly RsiEvidencePointer[] | undefined,
	roots: readonly string[],
): RsiEvidencePointer[] {
	if (!Array.isArray(list)) return [];
	return list.slice(0, 8).map((ev) => ({
		sessionId: scrubRsiText(String(ev?.sessionId ?? ""), 120, roots),
		...(typeof ev?.turnIndex === "number" && Number.isFinite(ev.turnIndex)
			? { turnIndex: Math.trunc(ev.turnIndex) }
			: {}),
		...(typeof ev?.toolName === "string" && ev.toolName
			? { toolName: scrubRsiText(ev.toolName, 80, roots) }
			: {}),
		...(typeof ev?.errorSignature === "string" && ev.errorSignature
			? { errorSignature: scrubRsiText(ev.errorSignature, RSI_MAX_ERROR_CHARS, roots) }
			: {}),
		...(typeof ev?.snippet === "string" && ev.snippet
			? { snippet: scrubRsiText(ev.snippet, RSI_MAX_ERROR_CHARS, roots) }
			: {}),
	}));
}

export const scrubReasons = (reasons: readonly string[], roots: readonly string[]): string[] =>
	reasons.map((r) => scrubRsiText(String(r), RSI_MAX_ERROR_CHARS, roots));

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
	if (!SKILL_SLUG_RE.test(draft.slug) || WINDOWS_RESERVED_SLUG_RE.test(draft.slug)) {
		reasons.push(`Invalid skill slug: ${draft.slug}`);
	}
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

function resolveSafeProjectDir(rawCwd: string | undefined, expectedCwd?: string): string {
	if (!rawCwd || !isAbsolute(rawCwd)) {
		throw new RsiAuditError("INVALID_PARAMS", "Absolute projectCwd is required for project-scoped proposals");
	}
	assertSafeRsiPath(rawCwd, "dir");
	const canonical = realpathNativeSafe(rawCwd) ?? resolve(rawCwd);
	if (expectedCwd) {
		if (!isAbsolute(expectedCwd)) {
			throw new RsiAuditError("INVALID_PARAMS", "Invalid bound projectCwd on proposal");
		}
		assertSafeRsiPath(expectedCwd, "dir");
		const expectedCanonical = realpathNativeSafe(expectedCwd) ?? resolve(expectedCwd);
		if (canonical !== expectedCanonical) {
			throw new RsiAuditError("PROJECT_MISMATCH", "projectCwd does not match audited proposal project");
		}
	}
	return canonical;
}

async function applyHarnessPatchProposal(
	deps: RsiOrchestratorDeps,
	report: RsiAuditReport,
	proposal: RsiProposalCard,
	input: RsiApplyProposalInput,
): Promise<RsiApplyResult> {
	const hp = proposal.harnessPatch;
	if (!hp) throw new RsiAuditError("INVALID_PROPOSAL", "Missing harnessPatch payload");
	const projectCwd =
		hp.scope === "project"
			? resolveSafeProjectDir(input.projectCwd ?? hp.projectCwd, hp.projectCwd)
			: (input.projectCwd ?? hp.projectCwd);
	const snapshot = await deps.getHarnessConfig(projectCwd);
	if (hp.scope === "project" && !snapshot.projectTrusted) {
		throw new RsiAuditError(
			"PROJECT_UNTRUSTED",
			"Project is not trusted; refusing project-layer harness patch",
		);
	}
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
	const onlyZeroNewFixes =
		gate.status === "blocked" &&
		gate.regressions === 0 &&
		!(gate.requiresLayaEval && !gate.layaOnline) &&
		gate.promptCharDelta <= 800 &&
		gate.maxAliasesInDomain <= 30 &&
		gate.reasons.length === 1 &&
		gate.reasons[0] === "Net-gain gate failed: candidate patch fixed 0 failing cases";
	if (gate.status !== "passed" && !onlyZeroNewFixes) {
		throw new RsiAuditError("REGRESSION_GATE_BLOCKED", gate.reasons.join("; ") || gate.status);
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

function readSkillLockSnapshot(targetFile: string): {
	exists: boolean;
	mtimeMs: number;
	size: number;
	sha256: string;
} {
	const st = lstatSafe(targetFile);
	if (!st) return { exists: false, mtimeMs: 0, size: 0, sha256: "" };
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new RsiAuditError("INVALID_PATH", `Refusing non-regular skill target: ${targetFile}`);
	}
	const content = fs.readFileSync(targetFile, "utf8");
	return { exists: true, mtimeMs: st.mtimeMs, size: st.size, sha256: sha256Hex(content) };
}

function assertSkillOptimisticLock(targetFile: string, lock: ReturnType<typeof readSkillLockSnapshot>): void {
	const cur = lstatSafe(targetFile);
	if (!lock.exists) {
		if (cur) throw new RsiAuditError("CONCURRENT_MODIFICATION", "Skill target was created concurrently");
		return;
	}
	if (!cur || cur.isSymbolicLink() || !cur.isFile()) {
		throw new RsiAuditError("CONCURRENT_MODIFICATION", "Skill target changed concurrently");
	}
	if (cur.mtimeMs !== lock.mtimeMs || cur.size !== lock.size) {
		throw new RsiAuditError("CONCURRENT_MODIFICATION", "Skill target mtime/size changed concurrently");
	}
	const curSha = sha256Hex(fs.readFileSync(targetFile, "utf8"));
	if (curSha !== lock.sha256) {
		throw new RsiAuditError("CONCURRENT_MODIFICATION", "Skill target content changed concurrently");
	}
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
		(input.expectedSha256 !== undefined && input.expectedSha256 !== check.expectedSha256)
	) {
		throw new RsiAuditError("SHA256_MISMATCH", "Skill draft content digest mismatch");
	}
	const layer = input.targetLayer ?? draft.targetLayer ?? "global";
	if (layer !== "project" && layer !== "global") {
		throw new RsiAuditError("INVALID_PARAMS", "targetLayer must be 'project' or 'global'");
	}
	const rawCwd = input.projectCwd ?? draft.projectCwd ?? deps.defaultCwd ?? "";
	let rootDir = join(deps.agentDir, "skills");
	if (layer === "project") {
		const canonicalCwd = resolveSafeProjectDir(rawCwd);
		const snapshot = await deps.getHarnessConfig(canonicalCwd);
		if (!snapshot.projectTrusted) {
			throw new RsiAuditError(
				"PROJECT_UNTRUSTED",
				"Project is not trusted; refusing project-layer skill installation",
			);
		}
		rootDir = join(canonicalCwd, ".agents", "skills");
	}
	const targetFile = join(rootDir, draft.slug, "SKILL.md");
	assertSafeRsiPath(targetFile, "file");
	assertContainedInRoot(rootDir, targetFile);
	const lock = readSkillLockSnapshot(targetFile);
	if (lock.exists && input.overwriteExisting !== true) {
		throw new RsiAuditError(
			"SKILL_ALREADY_EXISTS",
			`Skill "${draft.slug}" already exists; explicit overwrite confirmation required`,
		);
	}
	ensurePrivateDirTree(rootDir, dirname(targetFile));
	atomicWriteFileSync(targetFile, draft.content, {
		mkdir: false,
		mode: 0o600,
		beforeCommit: () => {
			assertSafeRsiPath(targetFile, "file");
			assertContainedInRoot(rootDir, targetFile);
			assertSkillOptimisticLock(targetFile, lock);
		},
	});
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
