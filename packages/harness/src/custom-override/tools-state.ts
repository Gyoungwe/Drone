import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { HarnessOverridePayload, HarnessScope } from "@gyoungwe/drone-contracts";
import {
	consumeHarnessToolInputConfirmed,
	deleteHarnessProposalPreview,
	isRestrictedHarnessSession,
} from "../permissions/harness-config-guard.ts";
import { readCtxTaintContext } from "../permissions/taint-guard.ts";
import type { configStore } from "./store.ts";

export const MAX_APPLIES_PER_SESSION = 3;
export const PROPOSAL_TTL_MS = 15 * 60 * 1000;
const MAX_PROPOSALS_PER_SESSION = 32;

export interface ProposalTicket {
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
	readonly inFlightProposals: Set<string>;
	applyCount: number;
	pendingApplies: number;
}

export function createHarnessToolsSessionState(): HarnessToolsSessionState {
	return { proposals: new Map(), inFlightProposals: new Set(), applyCount: 0, pendingApplies: 0 };
}

export function assertWritableHarnessSession(ctx: ExtensionContext, toolName: string): void {
	if (readCtxTaintContext(ctx)?.tainted === true) {
		throw new Error(`TAINTED_SESSION: ${toolName} is unconditionally denied in tainted sessions.`);
	}
	const restricted = isRestrictedHarnessSession(ctx);
	if (restricted) {
		throw new Error(`RESTRICTED_SESSION: ${toolName} is forbidden in ${restricted}.`);
	}
}

export function clearSessionProposals(state: HarnessToolsSessionState): void {
	for (const hash of state.proposals.keys()) deleteHarnessProposalPreview(hash);
	state.proposals.clear();
	state.inFlightProposals.clear();
	state.applyCount = 0;
	state.pendingApplies = 0;
}

export async function confirmExplicitAction(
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

export function pruneExpiredProposals(state: HarnessToolsSessionState, now: number): void {
	for (const [hash, ticket] of state.proposals) {
		if (now - ticket.createdAt > PROPOSAL_TTL_MS) {
			state.proposals.delete(hash);
			deleteHarnessProposalPreview(hash);
		}
	}
	while (state.proposals.size >= MAX_PROPOSALS_PER_SESSION) {
		const oldest = state.proposals.keys().next().value;
		if (!oldest) break;
		state.proposals.delete(oldest);
		deleteHarnessProposalPreview(oldest);
	}
}

export function assertTicketMatchesStore(
	store: ReturnType<typeof configStore>,
	ticket: ProposalTicket,
): void {
	const snap = store.get();
	if (snap.projectCwd !== ticket.projectCwd) {
		throw new Error("Project cwd changed since proposal; re-run harness_propose_edit.");
	}
	if (snap.effectiveHash !== ticket.baseHash) {
		throw new Error("Baseline effectiveHash changed since proposal; re-run harness_propose_edit.");
	}
	if (ticket.scope === "project" && !snap.projectTrusted) {
		throw new Error("PROJECT_UNTRUSTED: cannot apply project-level harness override");
	}
}

export function takeValidTicket(state: HarnessToolsSessionState, proposalHash: string): ProposalTicket {
	if (state.applyCount + state.pendingApplies >= MAX_APPLIES_PER_SESSION) {
		throw new Error(
			`Rate limit exceeded: at most ${MAX_APPLIES_PER_SESSION} harness override applies are allowed per session`,
		);
	}
	if (state.inFlightProposals.has(proposalHash)) {
		throw new Error("Proposal apply already in progress; concurrent replay rejected.");
	}
	const ticket = state.proposals.get(proposalHash);
	if (!ticket) throw new Error("Unknown or expired proposalHash. Run harness_propose_edit first.");
	if (Date.now() - ticket.createdAt > PROPOSAL_TTL_MS) {
		state.proposals.delete(proposalHash);
		deleteHarnessProposalPreview(proposalHash);
		throw new Error("Proposal ticket expired. Run harness_propose_edit again.");
	}
	return ticket;
}

export function verifyPostConfirmApply(
	state: HarnessToolsSessionState,
	store: ReturnType<typeof configStore>,
	ticket: ProposalTicket,
	ctx: ExtensionContext,
	toolName: string,
): void {
	assertWritableHarnessSession(ctx, toolName);
	if (state.applyCount >= MAX_APPLIES_PER_SESSION) {
		throw new Error(
			`Rate limit exceeded: at most ${MAX_APPLIES_PER_SESSION} harness override applies are allowed per session`,
		);
	}
	if (state.proposals.get(ticket.proposalHash) !== ticket) {
		throw new Error("Proposal ticket already consumed or superseded.");
	}
	if (Date.now() - ticket.createdAt > PROPOSAL_TTL_MS) {
		state.proposals.delete(ticket.proposalHash);
		deleteHarnessProposalPreview(ticket.proposalHash);
		throw new Error("Proposal ticket expired during confirmation. Run harness_propose_edit again.");
	}
	assertTicketMatchesStore(store, ticket);
}
