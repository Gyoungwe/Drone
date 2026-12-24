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
import { validateSkillDraft } from "./rsi-audit-apply";
import {
	collectAuditBundle,
	RSI_MAX_ERROR_CHARS,
	type RsiAuditBundle,
	scrubRsiMarkdown,
	scrubRsiText,
	serializeAuditBundle,
} from "./rsi-audit-collector";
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

function scrubEvidence(
	list: readonly RsiEvidencePointer[],
	projectRoots: readonly string[],
): RsiEvidencePointer[] {
	return list.slice(0, 8).map((ev) => ({
		sessionId: ev.sessionId.slice(0, 120),
		...(ev.turnIndex !== undefined ? { turnIndex: ev.turnIndex } : {}),
		...(ev.toolName ? { toolName: ev.toolName.slice(0, 80) } : {}),
		...(ev.errorSignature
			? { errorSignature: scrubRsiText(ev.errorSignature, RSI_MAX_ERROR_CHARS, projectRoots) }
			: {}),
		...(ev.snippet ? { snippet: scrubRsiText(ev.snippet, RSI_MAX_ERROR_CHARS, projectRoots) } : {}),
	}));
}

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
	cachedSnapshot?: HarnessConfigSnapshot;
}

async function evaluateHarnessCandidate(
	cand: RsiReviewCandidate,
	meta: { id: string; title: string; benefit: string; evidence: RsiEvidencePointer[] },
	ctx: Stage3Context,
): Promise<{ proposal?: RsiProposalCard; blocked?: RsiBlockedCandidate }> {
	const hp = cand.harnessPatch;
	if (!hp) return {};
	ctx.cachedSnapshot ??= await ctx.deps.getHarnessConfig(hp.projectCwd ?? ctx.projectCwd);
	const gate = await ctx.deps.evaluateHarnessPatch({
		baseGlobalOverride: ctx.cachedSnapshot.globalOverride,
		baseProjectOverride: ctx.cachedSnapshot.projectOverride,
		scope: hp.scope,
		patch: hp.patch,
		layer2Cases: ctx.layer2Cases,
		newFailureCases: ctx.newFailureCases,
		requiresLayaEval: hp.requiresLayaEval,
		layaOnline: ctx.layaOnline,
	});
	if (gate.status !== "passed") {
		return {
			blocked: {
				id: meta.id,
				kind: cand.kind,
				title: meta.title,
				gateStatus: gate.status,
				reasons: gate.reasons,
				regressedCaseIds: gate.regressedCaseIds,
			},
		};
	}
	return {
		proposal: {
			schema: "rsi-proposal-card/1",
			...meta,
			kind: "harness_patch",
			status: "pending",
			checkedByDefault: false,
			regressionGate: gate,
			harnessPatch: { ...hp, baseHash: hp.baseHash || ctx.cachedSnapshot.effectiveHash },
		},
	};
}

async function evaluateCandidate(
	cand: RsiReviewCandidate,
	ctx: Stage3Context,
): Promise<{ proposal?: RsiProposalCard; blocked?: RsiBlockedCandidate }> {
	const meta = {
		id: sanitizeRsiId(cand.id),
		title: scrubRsiText(cand.title, 140, ctx.projectRoots),
		benefit: scrubRsiText(cand.benefit, 240, ctx.projectRoots),
		evidence: scrubEvidence(cand.evidence, ctx.projectRoots),
	};
	if (cand.kind === "harness_patch") return evaluateHarnessCandidate(cand, meta, ctx);

	if (cand.kind === "skill_draft" && cand.skillDraft) {
		const check = await validateSkillDraft(cand.skillDraft, ctx.deps);
		if (!check.ok) {
			return {
				blocked: {
					id: meta.id,
					kind: cand.kind,
					title: meta.title,
					gateStatus: "blocked",
					reasons: check.reasons,
					regressedCaseIds: [],
				},
			};
		}
		return {
			proposal: {
				schema: "rsi-proposal-card/1",
				...meta,
				kind: "skill_draft",
				status: "pending",
				checkedByDefault: false,
				skillDraft: { ...cand.skillDraft, expectedSha256: check.expectedSha256, staticChecksPassed: true },
			},
		};
	}

	if (cand.kind === "laya_regression" && cand.layaRegression) {
		const cleanCases = cand.layaRegression.cases
			.map((c) => sanitizeCalibrationSample(c, ctx.runId, ctx.projectRoots))
			.filter((c): c is RsiCalibrationSample => c !== null);
		if (cleanCases.length === 0) {
			return {
				blocked: {
					id: meta.id,
					kind: cand.kind,
					title: meta.title,
					gateStatus: "blocked",
					reasons: ["No valid calibration cases"],
					regressedCaseIds: [],
				},
			};
		}
		return {
			proposal: {
				schema: "rsi-proposal-card/1",
				...meta,
				kind: "laya_regression",
				status: "pending",
				checkedByDefault: false,
				layaRegression: { cases: cleanCases },
			},
		};
	}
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
