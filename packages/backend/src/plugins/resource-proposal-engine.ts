import { basename } from "node:path";
import type {
	ContextualDecisionEffect,
	McpReloadReceipt,
	ResourceProposalApplyReceipt,
	ResourceProposalType,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type {
	PermissionConfirm,
	PermissionContextualOutcome,
	PermissionRequestMeta,
} from "@gyoungwe/drone-contracts/permissions";
import { publishResourceProposalReceipt } from "../extensions/host-ui-event-bridges";
import type { SafeFetchOptions } from "../nsh-host/handlers/skills-fetch";
import { type NshHostContext, NshHostError } from "../nsh-host/types";
import { sanitizeApprovalFeedback } from "../permissions/contextual-decision";
import type { GrantService } from "./grant-service";
import {
	applyApprovedResourceProposal,
	buildProposalApplyReceipt,
	sanitizeReceiptErrorText,
} from "./resource-proposal-apply";
import {
	type CatalogInspectKind,
	type InspectCatalogInput,
	inspectResourceCatalog,
} from "./resource-proposal-catalog";
import { resolveTrustedProposalTarget } from "./resource-proposal-whitelist";
import type { ScienceArchiveFetcher, ScienceSkillFetcher } from "./science-fetch";

export type { CatalogInspectKind, InspectCatalogInput };
export { inspectResourceCatalog, resolveTrustedProposalTarget };

export const MAX_PROPOSALS_PER_TURN = 1;

const ALLOWED_PROPOSE_KEYS = new Set(["proposalType", "targetId", "reason"]);
const VALID_PROPOSAL_TYPES = new Set<ResourceProposalType>([
	"install_missing",
	"enable_existing",
	"update_upstream",
	"dedup_archive",
]);
const ALLOWED_APPROVE_EFFECTS: Readonly<Record<ResourceProposalType, ReadonlySet<ContextualDecisionEffect>>> =
	{
		install_missing: new Set(["resource_install_global", "resource_install_project"]),
		enable_existing: new Set(["resource_enable_project", "resource_enable_global"]),
		update_upstream: new Set(["resource_update"]),
		dedup_archive: new Set(["resource_dedup_archive"]),
	};
type ConfirmWithSignal = (
	title: string,
	message: string,
	meta?: PermissionRequestMeta,
	signal?: AbortSignal,
) => Promise<boolean>;
export interface SessionLoaderRef {
	current?: { reload(): Promise<void>; getSkills(): { skills: readonly { name: string }[] } };
}

export function makeSessionLoaderHooks(ref: SessionLoaderRef) {
	return {
		reloadResourceLoader: () => ref.current?.reload() ?? Promise.resolve(),
		getLoadedSkills: () => ref.current?.getSkills().skills.map((s) => s.name) ?? [],
	};
}

export interface ResourceProposalSessionState {
	readonly mutedProposalTargets: Set<string>;
	turnProposalCount: number;
	resetTurn(): void;
}

export function createResourceProposalSessionState(): ResourceProposalSessionState {
	const state: ResourceProposalSessionState = {
		mutedProposalTargets: new Set<string>(),
		turnProposalCount: 0,
		resetTurn() {
			state.turnProposalCount = 0;
		},
	};
	return state;
}

export interface ResourceProposalEngineDeps {
	readonly agentDir: string;
	readonly cwd: string;
	readonly sessionId?: string;
	readonly projectTrusted: boolean;
	readonly nshCtx: NshHostContext;
	readonly confirm?: PermissionConfirm;
	readonly signal?: AbortSignal;
	readonly reloadResourceLoader?: () => Promise<void>;
	readonly reloadMcpSessions?: (cwd?: string) => Promise<McpReloadReceipt | undefined>;
	readonly getLoadedSkills?: () => readonly string[];
	readonly getRegisteredTools?: () => readonly string[];
	readonly fetchOpts?: SafeFetchOptions;
	readonly grantService?: GrantService;
	readonly sciencePackFetcher?: ScienceSkillFetcher;
	readonly scienceArchiveFetcher?: ScienceArchiveFetcher;
	readonly localAgPluginsDir?: string;
	readonly localPluginRoots?: readonly string[];
	readonly onReceipt?: (receipt: ResourceProposalApplyReceipt) => void;
}

function sanitizeReason(raw: unknown): string {
	return (sanitizeApprovalFeedback(raw) ?? "").slice(0, 400).trim();
}

function parseProposeInput(raw: unknown):
	| {
			readonly ok: true;
			readonly proposalType: ResourceProposalType;
			readonly targetId: string;
			readonly reason: string;
	  }
	| { readonly ok: false; readonly error: string; readonly message: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: "INVALID_ARGS", message: "propose requires an object payload" };
	}
	const rec = raw as Record<string, unknown>;
	const badKey = Object.keys(rec).find((k) => !ALLOWED_PROPOSE_KEYS.has(k));
	if (badKey) {
		return {
			ok: false,
			error: "UNTRUSTED_PROPOSAL_TARGET",
			message: `Forbidden propose field "${badKey}" (model may only pass proposalType, targetId, reason)`,
		};
	}
	const proposalType = rec.proposalType as ResourceProposalType;
	if (typeof proposalType !== "string" || !VALID_PROPOSAL_TYPES.has(proposalType)) {
		return { ok: false, error: "INVALID_ARGS", message: "Invalid proposalType" };
	}
	const targetId = typeof rec.targetId === "string" ? rec.targetId.trim() : "";
	if (!targetId) {
		return { ok: false, error: "UNTRUSTED_PROPOSAL_TARGET", message: "targetId is required" };
	}
	const reason = sanitizeReason(rec.reason);
	if (!reason) return { ok: false, error: "INVALID_ARGS", message: "reason is required" };
	return { ok: true, proposalType, targetId, reason };
}

/**
 * Orchestrates `capability_acquire({ action: "propose" })` with strict whitelist verification,
 * anti-nag turn quota + session mute, zero silent mutation, contextual inline card approval,
 * atomic execution, and immediate Pi-native same-turn hot-reload.
 */
export async function executeResourceProposal(
	rawInput: unknown,
	deps: ResourceProposalEngineDeps,
	sessionState: ResourceProposalSessionState,
): Promise<Record<string, unknown>> {
	const parsed = parseProposeInput(rawInput);
	if (!parsed.ok) {
		return { proposed: false, applied: false, error: parsed.error, message: parsed.message };
	}
	const { proposalType, targetId, reason } = parsed;

	// 1. Strict controlled whitelist validation BEFORE quota/UI/disk access.
	const validated = resolveTrustedProposalTarget(deps.agentDir, deps.cwd, proposalType, targetId, {
		projectTrusted: deps.projectTrusted,
		localAgPluginsDir: deps.localAgPluginsDir,
	});
	if (!validated.ok) {
		return { proposed: false, applied: false, error: validated.code, message: validated.error, targetId };
	}
	const { target } = validated;

	// 2. Session mute check (canonicalKey blocks case/whitespace/alias/proposalType bypasses).
	if (sessionState.mutedProposalTargets.has(target.canonicalKey)) {
		return { proposed: false, applied: false, muted: true, targetId: target.targetId, proposalType };
	}

	// 3. Per-turn card quota (MAX_PROPOSALS_PER_TURN = 1, checked synchronously before any await).
	if (sessionState.turnProposalCount >= MAX_PROPOSALS_PER_TURN) {
		return {
			proposed: false,
			applied: false,
			skipped: true,
			reason: "turn_card_quota_exceeded",
			targetId: target.targetId,
			proposalType,
		};
	}

	// 4. Zero silent mutation: if no interactive confirmation UI is available or already aborted, do not mutate.
	if (!deps.confirm) {
		return {
			proposed: false,
			applied: false,
			advisoryOnly: true,
			targetId: target.targetId,
			proposalType,
			resourceProposalContext: target.context,
			message: "Interactive approval UI is unavailable; no resource changes were made.",
		};
	}
	if (deps.signal?.aborted) {
		return {
			proposed: false,
			applied: false,
			cancelled: true,
			errorCode: "CANCELLED",
			error: "CANCELLED",
			muted: false,
			reloaded: false,
			pendingReload: false,
			targetId: target.targetId,
			proposalType,
			message: "Proposal was cancelled before approval.",
		};
	}

	// 5. Synchronous quota reservation + contextual inline PermissionRequest (`scenario: "resource_proposal"`).
	sessionState.turnProposalCount += 1;
	return await requestAndApplyProposal(target, reason, deps, sessionState);
}

function cancelledProposal(
	targetId: string,
	proposalType: ResourceProposalType,
	error = "CANCELLED",
	message = "Operation cancelled",
	cancelled = true,
) {
	return {
		proposed: true,
		applied: false,
		cancelled,
		errorCode: error,
		error,
		message,
		muted: false,
		reloaded: false,
		pendingReload: false,
		targetId,
		proposalType,
	};
}

async function confirmWithAbortRace(
	confirmFn: ConfirmWithSignal,
	title: string,
	message: string,
	meta: PermissionRequestMeta,
	signal?: AbortSignal,
): Promise<boolean> {
	if (!signal) return confirmFn(title, message, meta);
	if (signal.aborted) return false;
	return new Promise<boolean>((resolve, reject) => {
		const onAbort = () => resolve(false);
		signal.addEventListener("abort", onAbort, { once: true });
		const done =
			<T>(fn: (v: T) => void) =>
			(v: T) => {
				signal.removeEventListener("abort", onAbort);
				fn(v);
			};
		confirmFn(title, message, meta, signal).then(done(resolve), done(reject));
	});
}

async function requestAndApplyProposal(
	target: Extract<ReturnType<typeof resolveTrustedProposalTarget>, { ok: true }>["target"],
	reason: string,
	deps: ResourceProposalEngineDeps,
	sessionState: ResourceProposalSessionState,
): Promise<Record<string, unknown>> {
	const { proposalType, targetId, canonicalKey } = target;
	let outcome: PermissionContextualOutcome | undefined;
	let allowed = false;
	try {
		allowed = await confirmWithAbortRace(
			deps.confirm as ConfirmWithSignal,
			`resource_proposal:${targetId}`,
			reason,
			{
				kind: "other",
				explicit: true,
				sessionOnly: true,
				scenario: "resource_proposal",
				allowDenyFeedback: true,
				projectName: basename(deps.cwd) || deps.cwd,
				resourceProposalContext: target.context,
				onContextualOutcome: (next) => {
					outcome = next;
				},
			},
			deps.signal,
		);
	} catch (err) {
		if (deps.signal?.aborted) return cancelledProposal(targetId, proposalType);
		const msg = sanitizeReceiptErrorText(err) || "Approval confirmation failed";
		return cancelledProposal(targetId, proposalType, "APPROVAL_ERROR", msg, false);
	}
	if (
		outcome?.effect === "resource_dismiss_session" ||
		outcome?.effect === "deny" ||
		outcome?.allowed === false
	) {
		sessionState.mutedProposalTargets.add(canonicalKey);
		return {
			proposed: true,
			applied: false,
			dismissed: true,
			muted: true,
			targetId,
			proposalType,
			...(outcome.feedback ? { feedback: outcome.feedback } : {}),
		};
	}
	if (!allowed || deps.signal?.aborted) return cancelledProposal(targetId, proposalType);
	const effect = outcome?.effect;
	if (!outcome?.allowed || !effect || !ALLOWED_APPROVE_EFFECTS[proposalType].has(effect)) {
		return {
			proposed: true,
			applied: false,
			reloaded: false,
			pendingReload: false,
			error: "INVALID_APPROVAL_EFFECT",
			message: `Approval effect "${String(effect ?? "missing")}" is not valid for proposalType "${proposalType}"`,
			targetId,
		};
	}
	return executeAndPublishApprovedProposal(target, effect, deps, outcome?.requestId);
}

async function executeAndPublishApprovedProposal(
	target: Extract<ReturnType<typeof resolveTrustedProposalTarget>, { ok: true }>["target"],
	effect: ContextualDecisionEffect,
	deps: ResourceProposalEngineDeps,
	requestId?: string,
): Promise<Record<string, unknown>> {
	let applyReceipt: ResourceProposalApplyReceipt | undefined;
	try {
		const applied = await applyApprovedResourceProposal(target, effect, deps);
		applyReceipt = buildProposalApplyReceipt(target.canonicalKey, applied, deps.sessionId, requestId);
		return { proposed: true, ...applied, applyReceipt };
	} catch (err) {
		const errorCode = err instanceof NshHostError && err.code ? err.code : "APPLY_FAILED";
		const message = sanitizeReceiptErrorText(err) || "Resource proposal execution failed";
		applyReceipt = {
			...(requestId ? { requestId } : {}),
			...(deps.sessionId ? { sessionId: deps.sessionId } : {}),
			proposalId: target.canonicalKey,
			targetId: target.targetId,
			proposalType: target.proposalType,
			applied: false,
			reloaded: false,
			pendingReload: false,
			errorCode,
			message,
		};
		throw err;
	} finally {
		if (applyReceipt) {
			const receipt = applyReceipt;
			try {
				deps.onReceipt?.(receipt);
			} finally {
				publishResourceProposalReceipt({
					type: "resource_proposal_receipt",
					sessionId: deps.sessionId ?? "",
					...(requestId ? { requestId } : {}),
					receipt,
					at: Date.now(),
				});
			}
		}
	}
}
