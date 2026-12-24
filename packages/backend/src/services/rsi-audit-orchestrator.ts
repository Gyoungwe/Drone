import { randomBytes } from "node:crypto";
import type {
	HarnessConfigSnapshot,
	HarnessOverridePayload,
	HarnessScope,
	RsiAuditReport,
	RsiBlockedCandidate,
	RsiCalibrationSample,
	RsiEvidencePointer,
	RsiHarnessPatchPayload,
	RsiProposalCard,
	RsiRegressionGateResult,
} from "@gyoungwe/drone-contracts";
import { scrubEvidence, scrubReasons, validateSkillDraft } from "./rsi-audit-apply";
import {
	collectAuditBundle,
	type RsiAuditBundle,
	scrubRsiMarkdown,
	scrubRsiText,
	serializeAuditBundle,
} from "./rsi-audit-collector";
import { scrubRsiValue } from "./rsi-audit-scrub";
import {
	readLayaRegressionCases,
	sanitizeCalibrationSample,
	sanitizeRsiId,
	saveAuditBundleFile,
	saveAuditReport,
} from "./rsi-audit-store";

export {
	applyRsiProposal,
	dismissRsiProposal,
	RSI_MAX_SKILL_BYTES,
	RSI_MAX_SKILL_DESCRIPTION_CHARS,
	RsiAuditError,
} from "./rsi-audit-apply";

export const RSI_MAX_PROPOSALS = 3;

export interface RsiReviewCandidate {
	readonly id: string;
	readonly kind: "harness_patch" | "skill_draft" | "laya_regression";
	readonly title: string;
	readonly benefit: string;
	readonly evidence: readonly RsiEvidencePointer[];
	readonly harnessPatch?: RsiHarnessPatchPayload;
	readonly skillDraft?: {
		readonly slug: string;
		readonly description: string;
		readonly content: string;
		readonly targetLayer?: "project" | "global";
		readonly projectCwd?: string;
		readonly capsuleSha256?: string;
		readonly replayVerified?: boolean;
		readonly reviewVerdict?: "pass" | "fail";
	};
	readonly layaRegression?: { readonly cases: readonly RsiCalibrationSample[] };
}

export interface RsiReviewStageOutput {
	readonly summaryMarkdown: string;
	readonly candidates: readonly RsiReviewCandidate[];
	readonly auditTokensUsed?: number;
	readonly status?: "completed" | "partial";
}

export interface RsiOrchestratorDeps {
	readonly agentDir: string;
	readonly defaultCwd?: string;
	readonly projectRoots?: readonly string[];
	readonly layaOnline?: () => boolean;
	readonly previewMemoryGroom?: () => Promise<{
		supported: boolean;
		unsupportedReason?: string;
		suggestions: readonly { action: string }[];
	}>;
	readonly getHarnessConfig: (projectCwd?: string) => Promise<HarnessConfigSnapshot>;
	readonly saveHarnessConfig: (params: {
		scope: HarnessScope;
		projectCwd?: string;
		override: HarnessOverridePayload;
		summary: string;
	}) => Promise<HarnessConfigSnapshot>;
	readonly evaluateHarnessPatch: (input: {
		baseGlobalOverride: HarnessOverridePayload;
		baseProjectOverride?: HarnessOverridePayload;
		scope: HarnessScope;
		patch: HarnessOverridePayload;
		layer2Cases: readonly RsiCalibrationSample[];
		newFailureCases: readonly RsiCalibrationSample[];
		requiresLayaEval?: boolean;
		layaOnline: boolean;
	}) => Promise<RsiRegressionGateResult>;
	readonly verifySkillStatic?: (
		content: string,
		slug: string,
	) => Promise<{ ok: boolean; errors: readonly string[] }>;
	readonly runReviewAudit?: (input: {
		runId: string;
		bundlePath: string;
		bundleJson: string;
		bundle: RsiAuditBundle;
	}) => Promise<RsiReviewStageOutput>;
}

const pendingCard = (meta: CandidateMeta) => ({
	schema: "rsi-proposal-card/1" as const,
	...meta,
	status: "pending" as const,
	checkedByDefault: false as const,
});

function defaultSummaryMarkdown(bundle: RsiAuditBundle): string {
	if (bundle.emptyWeek) return "本周无新会话与人工纠偏记录，已跳过 LLM 巡检（0 Token）。";
	return [
		`# 每周工作台进化巡检（近 ${bundle.windowDays} 天）`,
		`- 扫描会话：${bundle.health.scannedSessions}（窗口内总计 ${bundle.health.totalSessionsInWindow}）`,
		`- 工具连续报错：${bundle.anomalies.repeatedToolErrors.length}；短问句误派：${bundle.anomalies.shortUtteranceMisroutes.length}`,
		`- 截断返工：${bundle.anomalies.compactionReworks.length}；Token 飙升会话：${bundle.health.tokenSpikeSessions}；人工纠偏：${bundle.health.manualOverrides}`,
	].join("\n");
}

interface Stage3Context {
	readonly runId: string;
	readonly deps: RsiOrchestratorDeps;
	readonly projectRoots: readonly string[];
	readonly projectCwd?: string;
	readonly layer2Cases: readonly RsiCalibrationSample[];
	readonly newFailureCases: readonly RsiCalibrationSample[];
	readonly layaOnline: boolean;
	readonly snapshots: Map<string, HarnessConfigSnapshot>;
}

type CandidateMeta = { id: string; title: string; benefit: string; evidence: RsiEvidencePointer[] };
type CandidateOutcome = { proposal?: RsiProposalCard; blocked?: RsiBlockedCandidate };

const blockedOf = (
	id: string,
	kind: RsiBlockedCandidate["kind"],
	title: string,
	reasons: readonly string[],
	gateStatus: RsiBlockedCandidate["gateStatus"] = "blocked",
	regressedCaseIds: readonly string[] = [],
): CandidateOutcome => ({ blocked: { id, kind, title, gateStatus, reasons, regressedCaseIds } });

async function evaluateHarnessCandidate(
	cand: RsiReviewCandidate,
	meta: CandidateMeta,
	ctx: Stage3Context,
): Promise<CandidateOutcome> {
	const hp = cand.harnessPatch;
	if (!hp) return {};
	const targetCwd = hp.projectCwd ?? ctx.projectCwd;
	const cacheKey = targetCwd ?? "";
	let snapshot = ctx.snapshots.get(cacheKey);
	if (!snapshot) {
		snapshot = await ctx.deps.getHarnessConfig(targetCwd);
		ctx.snapshots.set(cacheKey, snapshot);
	}
	const scrubbedPatch = scrubRsiValue(hp.patch, 4000, ctx.projectRoots) as HarnessOverridePayload;
	const gate = await ctx.deps.evaluateHarnessPatch({
		baseGlobalOverride: snapshot.globalOverride,
		baseProjectOverride: snapshot.projectOverride,
		scope: hp.scope,
		patch: scrubbedPatch,
		layer2Cases: ctx.layer2Cases,
		newFailureCases: ctx.newFailureCases,
		requiresLayaEval: hp.requiresLayaEval,
		layaOnline: ctx.layaOnline,
	});
	const reasons = scrubReasons(gate.reasons, ctx.projectRoots);
	if (gate.status !== "passed") {
		return blockedOf(meta.id, cand.kind, meta.title, reasons, gate.status, gate.regressedCaseIds);
	}
	return {
		proposal: {
			...pendingCard(meta),
			kind: "harness_patch",
			regressionGate: { ...gate, reasons },
			harnessPatch: {
				...hp,
				patch: scrubbedPatch,
				unifiedDiff: scrubRsiMarkdown(String(hp.unifiedDiff ?? ""), 8000, ctx.projectRoots),
				baseHash: snapshot.effectiveHash,
			},
		},
	};
}

async function evaluateSkillCandidate(
	cand: RsiReviewCandidate,
	meta: CandidateMeta,
	ctx: Stage3Context,
): Promise<CandidateOutcome> {
	if (!cand.skillDraft) return {};
	const scrubbedDraft = {
		...cand.skillDraft,
		description: scrubRsiText(String(cand.skillDraft.description ?? ""), 350, ctx.projectRoots),
		content: scrubRsiMarkdown(String(cand.skillDraft.content ?? ""), 4096, ctx.projectRoots),
	};
	const check = await validateSkillDraft(scrubbedDraft, ctx.deps);
	if (!check.ok)
		return blockedOf(meta.id, cand.kind, meta.title, scrubReasons(check.reasons, ctx.projectRoots));
	return {
		proposal: {
			...pendingCard(meta),
			kind: "skill_draft",
			skillDraft: { ...scrubbedDraft, expectedSha256: check.expectedSha256, staticChecksPassed: true },
		},
	};
}

function evaluateLayaCandidate(
	cand: RsiReviewCandidate,
	meta: CandidateMeta,
	ctx: Stage3Context,
): CandidateOutcome {
	if (!cand.layaRegression) return {};
	const rawCases = Array.isArray(cand.layaRegression.cases) ? cand.layaRegression.cases : [];
	const cleanCases = rawCases
		.map((c) => sanitizeCalibrationSample(c, ctx.runId, ctx.projectRoots))
		.filter((c): c is RsiCalibrationSample => c !== null);
	if (cleanCases.length === 0)
		return blockedOf(meta.id, cand.kind, meta.title, ["No valid calibration cases"]);
	return {
		proposal: { ...pendingCard(meta), kind: "laya_regression", layaRegression: { cases: cleanCases } },
	};
}

async function evaluateCandidate(cand: RsiReviewCandidate, ctx: Stage3Context): Promise<CandidateOutcome> {
	let safeId: string;
	try {
		safeId = sanitizeRsiId(cand.id);
	} catch {
		return blockedOf(
			"invalid-candidate",
			cand.kind ?? "harness_patch",
			scrubRsiText(String(cand.title ?? ""), 140, ctx.projectRoots),
			["Invalid proposal identifier"],
		);
	}
	const meta: CandidateMeta = {
		id: safeId,
		title: scrubRsiText(String(cand.title ?? ""), 140, ctx.projectRoots),
		benefit: scrubRsiText(String(cand.benefit ?? ""), 240, ctx.projectRoots),
		evidence: scrubEvidence(cand.evidence, ctx.projectRoots),
	};
	if (cand.kind === "harness_patch") return evaluateHarnessCandidate(cand, meta, ctx);
	if (cand.kind === "skill_draft") return evaluateSkillCandidate(cand, meta, ctx);
	if (cand.kind === "laya_regression") return evaluateLayaCandidate(cand, meta, ctx);
	return {};
}

export async function runRsiAudit(
	deps: RsiOrchestratorDeps,
	options: { windowDays?: number; projectCwd?: string; nowMs?: number } = {},
): Promise<RsiAuditReport> {
	const startedAt = Date.now();
	const nowMs = options.nowMs ?? startedAt;
	const runId = `rsi-${new Date(nowMs).toISOString().replaceAll(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
	const projectRoots = deps.projectRoots ?? (options.projectCwd ? [options.projectCwd] : []);
	const bundle = await collectAuditBundle({
		agentDir: deps.agentDir,
		windowDays: options.windowDays,
		nowMs,
		projectRoots,
		previewMemoryGroom: deps.previewMemoryGroom,
	});

	if (bundle.emptyWeek) {
		const report: RsiAuditReport = {
			version: 1,
			runId,
			createdAt: new Date(nowMs).toISOString(),
			status: "skipped",
			skipReason: "no-activity-in-window",
			summaryMarkdown: defaultSummaryMarkdown(bundle),
			health: { ...bundle.health, auditTokensUsed: 0, auditDurationMs: Math.max(0, Date.now() - startedAt) },
			proposals: [],
			blockedCandidates: [],
			memoryGroom: bundle.memoryGroom,
		};
		saveAuditReport(deps.agentDir, report);
		return report;
	}

	const bundleJson = serializeAuditBundle(bundle);
	const bundlePath = saveAuditBundleFile(deps.agentDir, runId, bundleJson);
	const stage2: RsiReviewStageOutput = deps.runReviewAudit
		? await deps.runReviewAudit({ runId, bundlePath, bundleJson, bundle })
		: { summaryMarkdown: defaultSummaryMarkdown(bundle), candidates: [], auditTokensUsed: 0 };

	const ctx: Stage3Context = {
		runId,
		deps,
		projectRoots,
		projectCwd: options.projectCwd,
		layer2Cases: readLayaRegressionCases(deps.agentDir),
		newFailureCases: bundle.synthesizedCases,
		layaOnline: deps.layaOnline ? deps.layaOnline() : false,
		snapshots: new Map(),
	};
	const proposals: RsiProposalCard[] = [];
	const blockedCandidates: RsiBlockedCandidate[] = [];

	for (const cand of stage2.candidates) {
		const outcome = await evaluateCandidate(cand, ctx);
		if (outcome.blocked) blockedCandidates.push(outcome.blocked);
		else if (outcome.proposal && proposals.length < RSI_MAX_PROPOSALS) proposals.push(outcome.proposal);
	}

	const report: RsiAuditReport = {
		version: 1,
		runId,
		createdAt: new Date(nowMs).toISOString(),
		status: stage2.status ?? "completed",
		summaryMarkdown: scrubRsiMarkdown(stage2.summaryMarkdown, 4000, projectRoots),
		health: {
			...bundle.health,
			auditTokensUsed: Math.max(0, Math.trunc(stage2.auditTokensUsed ?? 0)),
			auditDurationMs: Math.max(0, Date.now() - startedAt),
		},
		proposals,
		blockedCandidates,
		memoryGroom: bundle.memoryGroom,
	};
	saveAuditReport(deps.agentDir, report);
	return report;
}
