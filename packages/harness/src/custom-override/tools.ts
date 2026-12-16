import {
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { HarnessOverridePayload, HarnessScope, HarnessSection } from "@gyoungwe/drone-contracts";
import { type Static, Type } from "typebox";
import { consumeHarnessToolInputConfirmed } from "../permissions/harness-config-guard.ts";
import { enforceInvariants, formatUnifiedOverrideDiff, mergeOverridePatch } from "./merge.ts";
import { canonicalDigest, HarnessOverrideSchema, validateOverridePayload } from "./schema.ts";
import { configStore } from "./store.ts";

export const HARNESS_INSPECT_TOOL = "harness_inspect" as const;
export const HARNESS_PROPOSE_EDIT_TOOL = "harness_propose_edit" as const;
export const HARNESS_APPLY_OVERRIDE_TOOL = "harness_apply_override" as const;
export const HARNESS_RESET_TOOL = "harness_reset" as const;

export const MAX_APPLIES_PER_SESSION = 3;
const PROPOSAL_TTL_MS = 15 * 60 * 1000;
const MAX_PROPOSALS_PER_SESSION = 32;

interface ProposalTicket {
	readonly proposalHash: string;
	readonly scope: HarnessScope;
	readonly projectCwd: string | null;
	readonly baseHash: string;
	readonly nextOverride: HarnessOverridePayload;
	readonly summary: string;
	readonly unifiedDiff: string;
	readonly createdAt: number;
}

export interface HarnessToolsSessionState {
	readonly proposals: Map<string, ProposalTicket>;
	applyCount: number;
}

export function createHarnessToolsSessionState(): HarnessToolsSessionState {
	return { proposals: new Map(), applyCount: 0 };
}

export interface HarnessToolsOptions {
	agentDir?: string;
	state?: HarnessToolsSessionState;
}

async function confirmExplicitAction(
	ctx: ExtensionContext,
	rawInput: unknown,
	title: string,
	detail: string,
): Promise<boolean> {
	if (consumeHarnessToolInputConfirmed(rawInput)) return true;
	if (ctx.hasUI === false || !ctx.ui) return false;
	try {
		if (typeof ctx.ui.confirm === "function") {
			return Boolean(await ctx.ui.confirm(title, detail, { blockedKind: "permission" }));
		}
		if (typeof ctx.ui.select === "function") {
			const choice = await ctx.ui.select(`${title}\n\n${detail}`, ["Allow once", "Deny"], {
				blockedKind: "permission",
			});
			return choice === "Allow once";
		}
		return false;
	} catch {
		return false;
	}
}

function pruneExpiredProposals(state: HarnessToolsSessionState, now: number): void {
	for (const [hash, ticket] of state.proposals) {
		if (now - ticket.createdAt > PROPOSAL_TTL_MS) state.proposals.delete(hash);
	}
	while (state.proposals.size >= MAX_PROPOSALS_PER_SESSION) {
		const oldest = state.proposals.keys().next().value;
		if (!oldest) break;
		state.proposals.delete(oldest);
	}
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
		execute: async (_id, raw, _signal, _update, ctx) => {
			const input = raw as Static<typeof proposeParams>;
			const patch = validateOverridePayload(input.patch);
			const store = configStore(resolveAgentDir(), ctx.cwd || undefined);
			const current = store.get();
			if (input.scope === "project" && !current.projectTrusted) {
				throw new Error(
					"PROJECT_UNTRUSTED: cannot propose project-level harness override for untrusted project",
				);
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
			state.proposals.set(proposalHash, {
				proposalHash,
				scope: input.scope,
				projectCwd: current.projectCwd,
				baseHash: current.effectiveHash,
				nextOverride,
				summary,
				unifiedDiff,
				createdAt: now,
			});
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
		},
	};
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
		execute: async (_id, raw, _signal, _update, ctx) => {
			const input = raw as Static<typeof applyParams>;
			if (state.applyCount >= MAX_APPLIES_PER_SESSION) {
				throw new Error(
					`Rate limit exceeded: at most ${MAX_APPLIES_PER_SESSION} harness override applies are allowed per session`,
				);
			}
			const ticket = state.proposals.get(input.proposalHash);
			if (!ticket) {
				throw new Error("Unknown or expired proposalHash. Run harness_propose_edit first.");
			}
			if (Date.now() - ticket.createdAt > PROPOSAL_TTL_MS) {
				state.proposals.delete(input.proposalHash);
				throw new Error("Proposal ticket expired. Run harness_propose_edit again.");
			}
			const store = configStore(resolveAgentDir(), ctx.cwd || undefined);
			const current = store.get();
			if (current.effectiveHash !== ticket.baseHash) {
				throw new Error("Baseline effectiveHash changed since proposal; re-run harness_propose_edit.");
			}
			if (ticket.scope === "project" && !current.projectTrusted) {
				throw new Error("PROJECT_UNTRUSTED: cannot apply project-level harness override");
			}
			const detail = [
				`Scope: ${ticket.scope}`,
				`Summary: ${ticket.summary}`,
				`Proposal: ${ticket.proposalHash.slice(0, 16)}`,
				"",
				ticket.unifiedDiff,
			].join("\n");
			const confirmed = await confirmExplicitAction(ctx, raw, "Apply Harness Override", detail);
			if (!confirmed) {
				throw new Error("User denied or UI unavailable for harness_apply_override (fail-closed).");
			}
			state.applyCount += 1;
			state.proposals.delete(input.proposalHash);
			const updated = store.save(ticket.scope, ticket.nextOverride, ticket.summary);
			return jsonResult({
				applied: true,
				scope: ticket.scope,
				effectiveHash: updated.effectiveHash,
				sealStatus: updated.sealStatus,
				appliesRemaining: Math.max(0, MAX_APPLIES_PER_SESSION - state.applyCount),
				note: "Changes are sealed on disk and take effect at the next turn boundary (before_agent_start).",
			});
		},
	};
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
		execute: async (_id, raw, _signal, _update, ctx) => {
			const input = raw as Static<typeof resetParams>;
			const section: HarnessSection | "all" = input.section ?? "all";
			const store = configStore(resolveAgentDir(), ctx.cwd || undefined);
			const current = store.get();
			if (input.scope === "project" && !current.projectTrusted) {
				throw new Error("PROJECT_UNTRUSTED: cannot reset project-level harness override");
			}
			const detail = `Reset harness override\nScope: ${input.scope}\nSection: ${section}\nCurrent hash: ${current.effectiveHash.slice(0, 16)}`;
			const confirmed = await confirmExplicitAction(ctx, raw, "Reset Harness Override", detail);
			if (!confirmed) {
				throw new Error("User denied or UI unavailable for harness_reset (fail-closed).");
			}
			const updated = store.reset(input.scope, section);
			return jsonResult({
				reset: true,
				scope: input.scope,
				section,
				effectiveHash: updated.effectiveHash,
				sealStatus: updated.sealStatus,
			});
		},
	};
}

export function registerHarnessCustomTools(pi: ExtensionAPI, options: HarnessToolsOptions = {}): void {
	const state = options.state ?? createHarnessToolsSessionState();
	const opts: HarnessToolsOptions = { ...options, state };
	pi.on("session_start", () => {
		state.proposals.clear();
		state.applyCount = 0;
	});
	pi.on("session_shutdown", () => {
		state.proposals.clear();
		state.applyCount = 0;
	});
	pi.registerTool(makeHarnessInspectTool(opts));
	pi.registerTool(makeHarnessProposeEditTool(opts));
	pi.registerTool(makeHarnessApplyOverrideTool(opts));
	pi.registerTool(makeHarnessResetTool(opts));
}
