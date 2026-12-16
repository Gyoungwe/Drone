import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { HarnessSection } from "@gyoungwe/drone-contracts";
import { type Static, Type } from "typebox";
import {
	deleteHarnessProposalPreview,
	registerHarnessProposalPreview,
} from "../permissions/harness-config-guard.ts";
import { enforceInvariants, formatUnifiedOverrideDiff, mergeOverridePatch } from "./merge.ts";
import { canonicalDigest, HarnessOverrideSchema, validateOverridePayload } from "./schema.ts";
import { configStore } from "./store.ts";
import {
	assertTicketMatchesStore,
	assertWritableHarnessSession,
	clearSessionProposals,
	confirmExplicitAction,
	createHarnessToolsSessionState,
	type HarnessToolsSessionState,
	MAX_APPLIES_PER_SESSION,
	type ProposalTicket,
	pruneExpiredProposals,
	takeValidTicket,
	verifyPostConfirmApply,
} from "./tools-state.ts";

export {
	createHarnessToolsSessionState,
	type HarnessToolsSessionState,
	MAX_APPLIES_PER_SESSION,
} from "./tools-state.ts";

export const HARNESS_INSPECT_TOOL = "harness_inspect" as const;
export const HARNESS_PROPOSE_EDIT_TOOL = "harness_propose_edit" as const;
export const HARNESS_APPLY_OVERRIDE_TOOL = "harness_apply_override" as const;
export const HARNESS_RESET_TOOL = "harness_reset" as const;

export interface HarnessToolsOptions {
	agentDir?: string;
	state?: HarnessToolsSessionState;
}

const inspectParams = Type.Object({}, { additionalProperties: false });

const proposeParams = Type.Object(
	{
		scope: Type.Union([Type.Literal("global"), Type.Literal("project")]),
		patch: HarnessOverrideSchema,
		summary: Type.Optional(Type.String({ maxLength: 200 })),
	},
	{ additionalProperties: false },
);

const applyParams = Type.Object(
	{
		proposalHash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
	},
	{ additionalProperties: false },
);

const resetParams = Type.Object(
	{
		scope: Type.Union([Type.Literal("global"), Type.Literal("project"), Type.Literal("all")]),
		section: Type.Optional(
			Type.Union([
				Type.Literal("promptFragments"),
				Type.Literal("domainAliases"),
				Type.Literal("deliveryStyle"),
				Type.Literal("evaporation"),
				Type.Literal("all"),
			]),
		),
	},
	{ additionalProperties: false },
);

function jsonResult(details: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(details) }],
		details,
	};
}

export function makeHarnessInspectTool(
	options: HarnessToolsOptions = {},
): ToolDefinition<typeof inspectParams> {
	const resolveAgentDir = () => options.agentDir ?? getAgentDir();
	return {
		name: HARNESS_INSPECT_TOOL,
		label: "Harness · inspect",
		description:
			"Read-only inspection of effective harness configuration, layer provenance, diffs, bounds, and seal status.",
		exposure: "deferred",
		parameters: inspectParams,
		execute: async (_id, _raw, _signal, _update, ctx) => {
			const snapshot = configStore(resolveAgentDir(), ctx.cwd || undefined).get();
			return jsonResult(snapshot as unknown as Record<string, unknown>);
		},
	};
}

async function executeProposeEdit(
	agentDir: string,
	state: HarnessToolsSessionState,
	raw: unknown,
	ctx: ExtensionContext,
) {
	const input = raw as Static<typeof proposeParams>;
	const patch = validateOverridePayload(input.patch);
	const store = configStore(agentDir, ctx.cwd || undefined);
	const current = store.get();
	if (input.scope === "project" && !current.projectTrusted) {
		throw new Error("PROJECT_UNTRUSTED: cannot propose project-level harness override for untrusted project");
	}
	const baseLayer = input.scope === "project" ? current.projectOverride : current.globalOverride;
	const nextOverride = validateOverridePayload(mergeOverridePatch(baseLayer, patch));
	const preview = enforceInvariants(
		input.scope === "global" ? nextOverride : current.globalOverride,
		input.scope === "project" ? nextOverride : current.projectOverride,
	);
	const summary = input.summary?.trim() || `Update ${input.scope} harness override`;
	const { diffs, unifiedDiff } = formatUnifiedOverrideDiff(
		input.scope === "project" ? ".pi/drone-harness.json" : "drone/harness/override.json",
		baseLayer,
		nextOverride,
	);
	const now = Date.now();
	pruneExpiredProposals(state, now);
	const proposalHash = canonicalDigest({
		scope: input.scope,
		projectCwd: current.projectCwd,
		baseHash: current.effectiveHash,
		nextOverride,
		summary,
	});
	const ticket: ProposalTicket = {
		proposalHash,
		scope: input.scope,
		projectCwd: current.projectCwd,
		baseHash: current.effectiveHash,
		nextOverride,
		summary,
		unifiedDiff,
		createdAt: now,
	};
	state.proposals.set(proposalHash, ticket);
	registerHarnessProposalPreview(
		proposalHash,
		`Scope: ${ticket.scope}\nSummary: ${ticket.summary}\nProposal: ${proposalHash.slice(0, 16)}\n\n${unifiedDiff}`,
	);
	return jsonResult({
		proposalHash,
		baseHash: current.effectiveHash,
		nextEffectiveHash: preview.effectiveHash,
		scope: input.scope,
		summary,
		diffs,
		unifiedDiff,
		warnings: preview.clampWarnings,
	});
}

export function makeHarnessProposeEditTool(
	options: HarnessToolsOptions = {},
): ToolDefinition<typeof proposeParams> {
	const resolveAgentDir = () => options.agentDir ?? getAgentDir();
	const state = options.state ?? createHarnessToolsSessionState();
	return {
		name: HARNESS_PROPOSE_EDIT_TOOL,
		label: "Harness · propose edit",
		description:
			"Dry-run a declarative harness override patch, validate schema/safety, and return a diff + proposalHash without writing to disk.",
		exposure: "deferred",
		parameters: proposeParams,
		execute: (_id, raw, _signal, _update, ctx) => executeProposeEdit(resolveAgentDir(), state, raw, ctx),
	};
}

async function executeApplyOverride(
	agentDir: string,
	state: HarnessToolsSessionState,
	raw: unknown,
	ctx: ExtensionContext,
) {
	assertWritableHarnessSession(ctx, HARNESS_APPLY_OVERRIDE_TOOL);
	const input = raw as Static<typeof applyParams>;
	const ticket = takeValidTicket(state, input.proposalHash);
	const store = configStore(agentDir, ctx.cwd || undefined);
	assertTicketMatchesStore(store, ticket);
	const detail = [
		`Scope: ${ticket.scope}`,
		`Summary: ${ticket.summary}`,
		`Proposal: ${ticket.proposalHash.slice(0, 16)}`,
		"",
		ticket.unifiedDiff,
	].join("\n");
	state.pendingApplies += 1;
	state.inFlightProposals.add(input.proposalHash);
	try {
		const confirmed = await confirmExplicitAction(ctx, raw, "Apply Harness Override", detail);
		if (!confirmed) {
			throw new Error("User denied or UI unavailable for harness_apply_override (fail-closed).");
		}
		verifyPostConfirmApply(state, store, ticket, ctx, HARNESS_APPLY_OVERRIDE_TOOL);
		state.applyCount += 1;
		state.proposals.delete(input.proposalHash);
		deleteHarnessProposalPreview(input.proposalHash);
		const updated = store.save(ticket.scope, ticket.nextOverride, ticket.summary);
		return jsonResult({
			applied: true,
			scope: ticket.scope,
			effectiveHash: updated.effectiveHash,
			sealStatus: updated.sealStatus,
			appliesRemaining: Math.max(0, MAX_APPLIES_PER_SESSION - state.applyCount),
			note: "Changes are sealed on disk and take effect at the next turn boundary (before_agent_start).",
		});
	} finally {
		state.pendingApplies = Math.max(0, state.pendingApplies - 1);
		state.inFlightProposals.delete(input.proposalHash);
	}
}

export function makeHarnessApplyOverrideTool(
	options: HarnessToolsOptions = {},
): ToolDefinition<typeof applyParams> {
	const resolveAgentDir = () => options.agentDir ?? getAgentDir();
	const state = options.state ?? createHarnessToolsSessionState();
	return {
		name: HARNESS_APPLY_OVERRIDE_TOOL,
		label: "Harness · apply override",
		description:
			"Apply a validated harness proposalHash after explicit human confirmation (rate-limited to 3 per session; never auto-approved).",
		exposure: "deferred",
		parameters: applyParams,
		execute: (_id, raw, _signal, _update, ctx) => executeApplyOverride(resolveAgentDir(), state, raw, ctx),
	};
}

async function executeReset(agentDir: string, raw: unknown, ctx: ExtensionContext) {
	assertWritableHarnessSession(ctx, HARNESS_RESET_TOOL);
	const input = raw as Static<typeof resetParams>;
	const section: HarnessSection | "all" = input.section ?? "all";
	const store = configStore(agentDir, ctx.cwd || undefined);
	const current = store.get();
	if (input.scope === "project" && !current.projectTrusted) {
		throw new Error("PROJECT_UNTRUSTED: cannot reset project-level harness override");
	}
	const detail = `Reset harness override\nScope: ${input.scope}\nSection: ${section}\nCurrent hash: ${current.effectiveHash.slice(0, 16)}`;
	const confirmed = await confirmExplicitAction(ctx, raw, "Reset Harness Override", detail);
	if (!confirmed) {
		throw new Error("User denied or UI unavailable for harness_reset (fail-closed).");
	}
	assertWritableHarnessSession(ctx, HARNESS_RESET_TOOL);
	if (input.scope === "project" && !store.get().projectTrusted) {
		throw new Error("PROJECT_UNTRUSTED: project trust revoked during confirmation");
	}
	const updated = store.reset(input.scope, section);
	return jsonResult({
		reset: true,
		scope: input.scope,
		section,
		effectiveHash: updated.effectiveHash,
		sealStatus: updated.sealStatus,
	});
}

export function makeHarnessResetTool(options: HarnessToolsOptions = {}): ToolDefinition<typeof resetParams> {
	const resolveAgentDir = () => options.agentDir ?? getAgentDir();
	return {
		name: HARNESS_RESET_TOOL,
		label: "Harness · reset",
		description:
			"Reset whitelisted harness override scope/section back to built-in defaults after explicit human confirmation.",
		exposure: "deferred",
		parameters: resetParams,
		execute: (_id, raw, _signal, _update, ctx) => executeReset(resolveAgentDir(), raw, ctx),
	};
}

export function registerHarnessCustomTools(pi: ExtensionAPI, options: HarnessToolsOptions = {}): void {
	const state = options.state ?? createHarnessToolsSessionState();
	const opts: HarnessToolsOptions = { ...options, state };
	pi.on("session_start", () => {
		clearSessionProposals(state);
	});
	pi.on("session_shutdown", () => {
		clearSessionProposals(state);
	});
	pi.registerTool(makeHarnessInspectTool(opts));
	pi.registerTool(makeHarnessProposeEditTool(opts));
	pi.registerTool(makeHarnessApplyOverrideTool(opts));
	pi.registerTool(makeHarnessResetTool(opts));
}
