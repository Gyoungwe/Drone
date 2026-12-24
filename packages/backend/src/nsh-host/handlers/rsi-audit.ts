import {
	HARNESS_CONFIG,
	type HarnessConfigQuery,
	type HarnessConfigSnapshot,
	RSI_GATE,
	type RsiApplyProposalInput,
	type RsiDismissProposalInput,
	type RsiGateQuery,
	type RsiListReportsInput,
	type RsiRegressionGateResult,
	type RsiRunAuditNowInput,
} from "@gyoungwe/drone-contracts";
import { readBundledExtensions } from "../../extensions/bundled";
import { resolveGlobalMemoryDir } from "../../services/memory-global-dir";
import {
	applyRsiProposal,
	dismissRsiProposal,
	RsiAuditError,
	type RsiOrchestratorDeps,
	runRsiAudit,
} from "../../services/rsi-audit-orchestrator";
import { getAuditReport, listAuditReports } from "../../services/rsi-audit-store";
import { harnessRequests } from "../../session-engine/harness-requests";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";

function asRecord(raw: unknown): Record<string, unknown> {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_PARAMS", "Expected an object parameter");
	}
	return raw as Record<string, unknown>;
}

function mapRsiError(error: unknown): never {
	if (error instanceof NshHostError) throw error;
	if (error instanceof RsiAuditError) throw new NshHostError(error.code, error.message);
	throw new NshHostError("RSI_AUDIT_ERROR", error instanceof Error ? error.message : String(error));
}

function buildReadOnlyGroomPreview(ctx: NshHostContext): RsiOrchestratorDeps["previewMemoryGroom"] {
	const mem = ctx.backend.memory;
	if (!mem || typeof mem.groomPreview !== "function") return undefined;
	return async () => {
		const res = await mem.groomPreview?.({
			layer: "global",
			globalDir: resolveGlobalMemoryDir({ agentDir: ctx.agentDir }),
		});
		if (!res) return { supported: false, suggestions: [] };
		return { supported: true, suggestions: res.suggestions };
	};
}

function buildRsiDeps(ctx: NshHostContext, overrides?: Partial<RsiOrchestratorDeps>): RsiOrchestratorDeps {
	const bundled = ctx.extensionRoots?.length
		? () => readBundledExtensions(ctx.extensionRoots ?? [])
		: undefined;
	const request = harnessRequests(bundled, () => undefined);
	ctx.onClose?.(() => request.dispose());

	return {
		agentDir: ctx.agentDir,
		defaultCwd: ctx.defaultCwd,
		projectRoots: [...ctx.workspaceRoots],
		previewMemoryGroom: buildReadOnlyGroomPreview(ctx),
		getHarnessConfig: (projectCwd) =>
			request<HarnessConfigSnapshot>(HARNESS_CONFIG, {
				agentDir: ctx.agentDir,
				...(projectCwd ? { projectCwd } : {}),
				op: "get",
			} satisfies HarnessConfigQuery),
		saveHarnessConfig: ({ scope, projectCwd, override, summary }) =>
			request<HarnessConfigSnapshot>(HARNESS_CONFIG, {
				agentDir: ctx.agentDir,
				...(projectCwd ? { projectCwd } : {}),
				op: "save",
				scope,
				override,
				summary,
			} satisfies HarnessConfigQuery),
		evaluateHarnessPatch: (input) =>
			request<RsiRegressionGateResult>(RSI_GATE, {
				op: "evaluateHarnessPatch",
				baseGlobalOverride: input.baseGlobalOverride,
				baseProjectOverride: input.baseProjectOverride,
				scope: input.scope,
				patch: input.patch,
				layer2Cases: input.layer2Cases,
				newFailureCases: input.newFailureCases,
				requiresLayaEval: input.requiresLayaEval,
				layaOnline: input.layaOnline,
			} satisfies RsiGateQuery),
		...overrides,
	};
}

export function createRsiAuditHandlers(
	ctx: NshHostContext,
	overrides?: Partial<RsiOrchestratorDeps>,
): Record<string, RpcHandler> {
	const deps = buildRsiDeps(ctx, overrides);
	const guard = async <T>(fn: () => Promise<T> | T): Promise<T> => {
		try {
			return await fn();
		} catch (error) {
			mapRsiError(error);
		}
	};

	return {
		"rsi.listReports": (rawInput) =>
			guard(() => listAuditReports(ctx.agentDir, (asRecord(rawInput) as RsiListReportsInput).limit)),
		"rsi.getReport": (rawRunId) =>
			guard(() => {
				const runId = typeof rawRunId === "string" ? rawRunId.trim() : "";
				if (!runId) throw new NshHostError("INVALID_PARAMS", "runId is required");
				const report = getAuditReport(ctx.agentDir, runId);
				if (!report) throw new NshHostError("NOT_FOUND", `Unknown RSI audit report: ${runId}`);
				return report;
			}),
		"rsi.runAuditNow": (rawInput) =>
			guard(() => {
				const input = asRecord(rawInput) as RsiRunAuditNowInput;
				if (
					input.windowDays !== undefined &&
					(typeof input.windowDays !== "number" || !Number.isFinite(input.windowDays))
				) {
					throw new NshHostError("INVALID_PARAMS", "windowDays must be a finite number");
				}
				if (input.projectCwd !== undefined && typeof input.projectCwd !== "string") {
					throw new NshHostError("INVALID_PARAMS", "projectCwd must be a string");
				}
				return runRsiAudit(deps, { windowDays: input.windowDays, projectCwd: input.projectCwd });
			}),
		"rsi.applyProposal": (rawInput) =>
			guard(() => {
				const input = asRecord(rawInput) as Partial<RsiApplyProposalInput>;
				if (typeof input.runId !== "string" || typeof input.proposalId !== "string") {
					throw new NshHostError("INVALID_PARAMS", "runId and proposalId are required");
				}
				if (
					input.targetLayer !== undefined &&
					input.targetLayer !== "project" &&
					input.targetLayer !== "global"
				) {
					throw new NshHostError("INVALID_PARAMS", "targetLayer must be 'project' or 'global'");
				}
				if (input.projectCwd !== undefined && typeof input.projectCwd !== "string") {
					throw new NshHostError("INVALID_PARAMS", "projectCwd must be a string");
				}
				if (input.overwriteExisting !== undefined && typeof input.overwriteExisting !== "boolean") {
					throw new NshHostError("INVALID_PARAMS", "overwriteExisting must be a boolean");
				}
				if (input.expectedSha256 !== undefined && typeof input.expectedSha256 !== "string") {
					throw new NshHostError("INVALID_PARAMS", "expectedSha256 must be a string");
				}
				return applyRsiProposal(deps, input as RsiApplyProposalInput);
			}),
		"rsi.dismissProposal": (rawInput) =>
			guard(() => {
				const input = asRecord(rawInput) as Partial<RsiDismissProposalInput>;
				if (typeof input.runId !== "string" || typeof input.proposalId !== "string") {
					throw new NshHostError("INVALID_PARAMS", "runId and proposalId are required");
				}
				return dismissRsiProposal(ctx.agentDir, input as RsiDismissProposalInput);
			}),
	};
}
