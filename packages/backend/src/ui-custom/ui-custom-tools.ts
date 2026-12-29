import { isDroneSafeMode } from "@gyoungwe/drone-contracts";
import { type PermissionContextualOutcome, resolveTrustTier } from "@gyoungwe/drone-contracts/permissions";
import { Type } from "typebox";
import type { InlineExtension, ToolDefinition } from "../session-engine/sdk";
import {
	commitUiProposal,
	type PreparedUiProposal,
	prepareUiProposal,
	type UiCustomToolsDeps,
} from "./ui-custom-tools-prepare";
import { createUiOverridesStore } from "./ui-overrides-store";
import { UI_SPEC_CATALOG_SUMMARY } from "./ui-spec-schema";
import { createUiViewsStore } from "./ui-views-store";

export type { UiCustomToolsDeps } from "./ui-custom-tools-prepare";
export const UI_INSPECT_CUSTOMIZATION_TOOL = "ui_inspect_customization" as const;
export const UI_PROPOSE_CUSTOMIZATION_TOOL = "ui_propose_customization" as const;
export const MAX_UI_CUSTOM_APPLIES_PER_SESSION = 5;

const INSPECT_PARAMS = Type.Object({}, { additionalProperties: false });
const PROPOSE_PARAMS = Type.Object(
	{
		kind: Type.Union([Type.Literal("l1_override"), Type.Literal("l2_view"), Type.Literal("l2_delete")]),
		scope: Type.Union([Type.Literal("global"), Type.Literal("project")]),
		patch: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
		spec: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
		viewId: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
		summary: Type.Optional(Type.String({ maxLength: 200 })),
	},
	{ additionalProperties: false },
);

const toolJson = (data: Record<string, unknown>, isError = false) => ({
	content: [{ type: "text" as const, text: JSON.stringify(data) }],
	details: data,
	...(isError ? { isError: true } : {}),
});

function readTaintReason(ctx: unknown): string | undefined {
	if (!ctx || typeof ctx !== "object") return undefined;
	const raw = (ctx as Record<string, unknown>).__droneTaintContext;
	if (!raw || typeof raw !== "object") return undefined;
	const taint = raw as { tainted?: boolean; trustTier?: string; taintSources?: readonly string[] };
	if (
		taint.tainted !== true &&
		resolveTrustTier(taint as Parameters<typeof resolveTrustTier>[0]) === "internal"
	) {
		return undefined;
	}
	const sources = Array.isArray(taint.taintSources)
		? taint.taintSources.filter((s) => typeof s === "string")
		: [];
	return sources.length > 0 ? sources.join(", ") : "unverified external input";
}

function readRestrictedSession(ctx: unknown): string | undefined {
	if (!ctx || typeof ctx !== "object") return undefined;
	const rec = ctx as Record<string, unknown>;
	if (rec.__droneChildSession === true || rec.isChildSession === true || rec.childSession === true) {
		return "child/subagent session";
	}
	if (rec.__droneReadOnly === true || rec.readOnly === true || rec.readonly === true) {
		return "read-only bot session";
	}
	const sessionFile = (
		rec.sessionManager as { getSessionFile?: () => string | undefined } | undefined
	)?.getSessionFile?.();
	if (typeof sessionFile === "string" && /(?:^|[/\\])subagent-sessions(?:[/\\]|$)/iu.test(sessionFile)) {
		return "child/subagent session";
	}
	return undefined;
}

function checkProposalPreconditions(
	ctx: unknown,
	deps: UiCustomToolsDeps,
	state: { applyCount: number },
): string | undefined {
	const taintSource = readTaintReason(ctx);
	if (taintSource) {
		return `TAINTED_SESSION: ${UI_PROPOSE_CUSTOMIZATION_TOOL} is unconditionally denied while tainted by ${taintSource}.`;
	}
	const restricted = readRestrictedSession(ctx);
	if (restricted)
		return `RESTRICTED_SESSION: ${UI_PROPOSE_CUSTOMIZATION_TOOL} is forbidden in ${restricted}.`;
	if (deps.isSafeMode?.() ?? isDroneSafeMode()) {
		return `SAFE_MODE_ACTIVE: ${UI_PROPOSE_CUSTOMIZATION_TOOL} is disabled while Safe Mode is active.`;
	}
	if (state.applyCount >= MAX_UI_CUSTOM_APPLIES_PER_SESSION) {
		return `RATE_LIMIT: at most ${MAX_UI_CUSTOM_APPLIES_PER_SESSION} UI customization proposals per session.`;
	}
	return undefined;
}

async function runProposalConfirm(
	deps: UiCustomToolsDeps,
	proposal: PreparedUiProposal,
	signal?: AbortSignal,
): Promise<{ readonly allowed: boolean; readonly feedback?: string }> {
	if (!deps.confirm || signal?.aborted) return { allowed: false };
	let outcome: PermissionContextualOutcome | undefined;
	let sawOutcome = false;
	let onAbort: (() => void) | undefined;
	try {
		const confirmPromise = deps.confirm(`ui_customization:${proposal.kind}`, proposal.preview, {
			kind: "other",
			explicit: true,
			sessionOnly: true,
			scenario: "ui_customization",
			allowDenyFeedback: true,
			intentSummary: proposal.summary,
			resourceProposalContext: { resourceKind: proposal.kind, summary: proposal.summary },
			onContextualOutcome: (next) => {
				sawOutcome = true;
				outcome = next;
			},
		});
		const allowed = signal
			? await Promise.race([
					confirmPromise,
					new Promise<boolean>((resolve) => {
						onAbort = () => resolve(false);
						signal.addEventListener("abort", onAbort, { once: true });
					}),
				])
			: await confirmPromise;
		if (signal?.aborted || allowed !== true) {
			return { allowed: false, ...(outcome?.feedback ? { feedback: outcome.feedback } : {}) };
		}
		if (sawOutcome && (outcome?.allowed !== true || outcome.effect !== "allow_once")) {
			return { allowed: false, ...(outcome?.feedback ? { feedback: outcome.feedback } : {}) };
		}
		return { allowed: true, ...(outcome?.feedback ? { feedback: outcome.feedback } : {}) };
	} catch {
		return { allowed: false };
	} finally {
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
}

/** Pure read-only deferred tool returning L1/L2 customization state and the 15-primitive/6-action catalog. */
export function createUiInspectCustomizationTool(
	deps: UiCustomToolsDeps,
): ToolDefinition<typeof INSPECT_PARAMS> {
	return {
		name: UI_INSPECT_CUSTOMIZATION_TOOL,
		label: "UI · inspect customization",
		description:
			"Read-only inspection of current L1 UI overrides, L2 declarative custom views, built-in templates, 4 mount slots, and the 15-primitive / 6-action catalog.",
		exposure: "deferred",
		parameters: INSPECT_PARAMS,
		execute: async () => {
			const safeMode = deps.isSafeMode?.() ?? isDroneSafeMode();
			const overrides = createUiOverridesStore(deps.agentDir, { cwd: deps.cwd, safeMode }).get();
			const views = createUiViewsStore(deps.agentDir, { cwd: deps.cwd, safeMode }).list();
			return toolJson({
				safeMode,
				overrides: { status: overrides.status, effective: overrides.effective },
				views: views.views.map((v) => ({
					id: v.spec.id,
					title: v.spec.title,
					scope: v.scope,
					mounts: v.spec.mounts,
				})),
				templates: views.templates.map((t) => ({ id: t.id, title: t.title, mounts: t.mounts })),
				catalog: UI_SPEC_CATALOG_SUMMARY,
			});
		},
	};
}

/** User-gated deferred tool proposing L1/L2 UI customizations with explicit single-use confirmation and taint hard-deny. */
export function createUiProposeCustomizationTool(
	deps: UiCustomToolsDeps,
): ToolDefinition<typeof PROPOSE_PARAMS> {
	const state = { applyCount: 0 };
	return {
		name: UI_PROPOSE_CUSTOMIZATION_TOOL,
		label: "UI · propose customization",
		description:
			"Validate and propose a declarative L1 UI override or L2 UiSpecV1 research panel for explicit human confirmation before sealing to disk.",
		exposure: "deferred",
		parameters: PROPOSE_PARAMS,
		execute: async (_toolCallId, rawParams, signal, _update, ctx) => {
			if (signal?.aborted) return toolJson({ applied: false, denied: true, error: "Aborted" }, true);
			const blocked = checkProposalPreconditions(ctx, deps, state);
			if (blocked) return toolJson({ applied: false, blocked: true, error: blocked }, true);
			let proposal: PreparedUiProposal;
			try {
				proposal = prepareUiProposal(deps, rawParams);
			} catch (error) {
				return toolJson(
					{ applied: false, error: error instanceof Error ? error.message : String(error) },
					true,
				);
			}
			if (!deps.confirm) {
				return toolJson(
					{ applied: false, error: "Explicit human confirmation channel unavailable (fail-closed)." },
					true,
				);
			}
			const { allowed, feedback } = await runProposalConfirm(deps, proposal, signal);
			if (!allowed || signal?.aborted) {
				return toolJson({ applied: false, denied: true, ...(feedback ? { feedback } : {}) });
			}
			const postBlocked = checkProposalPreconditions(ctx, deps, state);
			if (postBlocked) return toolJson({ applied: false, blocked: true, error: postBlocked }, true);
			try {
				state.applyCount += 1;
				return toolJson(commitUiProposal(deps, proposal));
			} catch (error) {
				state.applyCount = Math.max(0, state.applyCount - 1);
				return toolJson(
					{ applied: false, error: error instanceof Error ? error.message : String(error) },
					true,
				);
			}
		},
	};
}

/** Inline Pi extension registering the 2 deferred UI customization tools (zero System Prefix drift). */
export const createUiCustomToolsExtension = (deps: UiCustomToolsDeps): InlineExtension => ({
	name: "drone-ui-custom-tools",
	factory: (pi) => {
		pi.registerTool(createUiInspectCustomizationTool(deps));
		pi.registerTool(createUiProposeCustomizationTool(deps));
	},
});
