import { redactSecrets } from "@gyoungwe/drone-contracts";
import type {
	ContextualDecisionEffect,
	McpReloadReceipt,
	PluginScope,
	ResourceSourceOrigin,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type { SafeFetchOptions } from "../nsh-host/handlers/skills-fetch";
import type { NshHostContext } from "../nsh-host/types";
import { NshHostError } from "../nsh-host/types";
import type { GrantService } from "./grant-service";
import { executeVerifiedMutation, type MutationOutcome } from "./resource-proposal-apply-mutations";
import { approvalBindingsEqual } from "./resource-proposal-binding";
import { type ResolvedProposalTarget, resolveTrustedProposalTarget } from "./resource-proposal-whitelist";
import type { ScienceArchiveFetcher, ScienceSkillFetcher } from "./science-fetch";

export interface ApplyProposalDeps {
	readonly agentDir: string;
	readonly cwd: string;
	readonly projectTrusted: boolean;
	readonly nshCtx: NshHostContext;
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
}

export interface FailedProposalItem {
	readonly name: string;
	readonly error: string;
}

export type AppliedProposalResult =
	| {
			readonly applied: true;
			readonly targetId: string;
			readonly proposalType: ResolvedProposalTarget["proposalType"];
			readonly scope: PluginScope;
			readonly reloaded: boolean;
			readonly pendingReload: boolean;
			readonly matchedSessions?: number;
			readonly reloadError?: string;
			readonly failedItems?: readonly FailedProposalItem[];
			readonly mcpReloadReceipt?: McpReloadReceipt;
			readonly sourceOrigin?: ResourceSourceOrigin;
			readonly bundleSha256?: string;
			readonly readyTools: readonly string[];
			readonly readySkills: readonly string[];
			readonly receipt: Record<string, unknown>;
	  }
	| {
			readonly applied: false;
			readonly error:
				| "UNTRUSTED_PROPOSAL_TARGET"
				| "APPROVAL_BINDING_DRIFT"
				| "APPLY_FAILED"
				| "NO_MATCHING_ITEMS"
				| "ALREADY_UP_TO_DATE"
				| "CANCELLED";
			readonly errorCode:
				| "UNTRUSTED_PROPOSAL_TARGET"
				| "APPROVAL_BINDING_DRIFT"
				| "APPLY_FAILED"
				| "NO_MATCHING_ITEMS"
				| "ALREADY_UP_TO_DATE"
				| "CANCELLED";
			readonly message: string;
			readonly targetId: string;
			readonly proposalType: ResolvedProposalTarget["proposalType"];
			readonly reloaded: false;
			readonly pendingReload: false;
			readonly cancelled?: boolean;
			readonly requiresRePreview?: boolean;
			readonly failedItems?: readonly FailedProposalItem[];
			readonly receipt?: Record<string, unknown>;
	  };

const LOCAL_ABS_PATH_RE =
	/(?:[A-Za-z]:[\\/][^\s"'`<>|]+|(?<![A-Za-z0-9_.:/-])\/(?:Users|home|private|var|tmp|opt|etc|root|Volumes|mnt|Library|Applications|srv|usr|bin|sbin|lib|data)\/[^\s"'`<>|]+)/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape sequences before control chars
const RECEIPT_ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/gu;
const RECEIPT_CTRL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]/gu;

export function sanitizeReceiptErrorText(raw: unknown): string {
	const text = (raw instanceof Error ? raw.message : String(raw ?? ""))
		.replaceAll(RECEIPT_ANSI_RE, "")
		.replaceAll(/[\r\n\t]+/gu, " ")
		.replaceAll(RECEIPT_CTRL_OR_FORMAT_RE, "")
		.replaceAll(LOCAL_ABS_PATH_RE, "[path]");
	return redactSecrets(text, undefined, "[redacted]", { highEntropy: false }).trim().slice(0, 200);
}

export function sanitizeMcpReloadReceipt(receipt: McpReloadReceipt): McpReloadReceipt {
	return {
		...receipt,
		failed: receipt.failed.map((f) => ({
			sessionId: sanitizeReceiptErrorText(f.sessionId),
			error: sanitizeReceiptErrorText(f.error),
		})),
	};
}

function sanitizeReloadError(err: unknown): string {
	return sanitizeReceiptErrorText(err);
}

function targetFingerprintMatches(
	a: ResolvedProposalTarget,
	b: ResolvedProposalTarget,
): { readonly ok: boolean; readonly drift: boolean } {
	if (a.kind !== b.kind || a.canonicalKey !== b.canonicalKey || a.proposalType !== b.proposalType) {
		return { ok: false, drift: false };
	}
	if (a.kind === "pack" && b.kind === "pack") {
		const same = approvalBindingsEqual(a.approvalBinding, b.approvalBinding);
		return { ok: same, drift: !same };
	}
	if (a.kind === "mcp" && b.kind === "mcp") {
		const sameTransport =
			a.item.transport === b.item.transport &&
			a.item.url === b.item.url &&
			a.item.command === b.item.command &&
			JSON.stringify(a.item.args ?? []) === JSON.stringify(b.item.args ?? []);
		const sameBinding = approvalBindingsEqual(a.approvalBinding, b.approvalBinding);
		return { ok: sameTransport && sameBinding, drift: !(sameTransport && sameBinding) };
	}
	if (a.kind === "local_ag" && b.kind === "local_ag") {
		const same =
			a.localAg.dirPath === b.localAg.dirPath && approvalBindingsEqual(a.approvalBinding, b.approvalBinding);
		return { ok: same, drift: !same };
	}
	if (a.kind === "update_plugin" && b.kind === "update_plugin") {
		const same =
			a.latestCommit === b.latestCommit &&
			a.record.installId === b.record.installId &&
			a.record.scope === b.record.scope &&
			(a.record.projectCwd ?? "") === (b.record.projectCwd ?? "") &&
			a.record.activeRevision === b.record.activeRevision &&
			a.record.manifest.version === b.record.manifest.version;
		return { ok: same, drift: !same };
	}
	if (a.kind === "update_skill" && b.kind === "update_skill") {
		const same = a.slug === b.slug && a.repo === b.repo && a.latestCommit === b.latestCommit;
		return { ok: same, drift: !same };
	}
	if (a.kind === "dedup" && b.kind === "dedup") {
		const same = a.item.id === b.item.id && a.item.relativePath === b.item.relativePath;
		return { ok: same, drift: !same };
	}
	if (a.kind === "skill" && b.kind === "skill") {
		const same = a.source.id === b.source.id && a.item.installSpec === b.item.installSpec;
		return { ok: same, drift: !same };
	}
	return { ok: true, drift: false };
}

function isMcpReloadReceipt(raw: unknown): raw is McpReloadReceipt {
	return Boolean(
		raw &&
			typeof raw === "object" &&
			typeof (raw as McpReloadReceipt).reloaded === "number" &&
			typeof (raw as McpReloadReceipt).deferred === "number" &&
			Array.isArray((raw as McpReloadReceipt).failed),
	);
}

async function runSameTurnHotReload(
	deps: ApplyProposalDeps,
	reloadCwd: string | undefined,
): Promise<{
	readonly reloaded: boolean;
	readonly pendingReload: boolean;
	readonly matchedSessions?: number;
	readonly reloadError?: string;
	readonly mcpReloadReceipt?: McpReloadReceipt;
	readonly failedReloadItems?: readonly FailedProposalItem[];
}> {
	const errors: string[] = [];
	const failedReloadItems: FailedProposalItem[] = [];
	let loaderReloaded = false;
	let pendingReload = false;
	let mcpReloadReceipt: McpReloadReceipt | undefined;
	let matchedSessions: number | undefined;
	if (deps.reloadResourceLoader) {
		try {
			await deps.reloadResourceLoader();
			loaderReloaded = true;
		} catch (err) {
			const msg = sanitizeReloadError(err);
			errors.push(`resourceLoader: ${msg}`);
			failedReloadItems.push({ name: "resourceLoader", error: msg });
		}
	}
	if (deps.reloadMcpSessions) {
		try {
			const receipt = await deps.reloadMcpSessions(reloadCwd);
			if (isMcpReloadReceipt(receipt)) {
				const cleanReceipt = sanitizeMcpReloadReceipt(receipt);
				mcpReloadReceipt = cleanReceipt;
				matchedSessions =
					cleanReceipt.matchedSessions ??
					cleanReceipt.reloaded + cleanReceipt.deferred + cleanReceipt.failed.length;
				if (cleanReceipt.deferred > 0) pendingReload = true;
				for (const f of cleanReceipt.failed) {
					errors.push(`mcpSession(${f.sessionId}): ${f.error}`);
					failedReloadItems.push({ name: f.sessionId, error: f.error });
				}
			}
		} catch (err) {
			const msg = sanitizeReloadError(err);
			errors.push(`mcpSessions: ${msg}`);
			failedReloadItems.push({ name: "mcpSessions", error: msg });
		}
	}
	const mcpMatchedZero =
		mcpReloadReceipt !== undefined &&
		(matchedSessions === 0 ||
			(mcpReloadReceipt.reloaded === 0 &&
				mcpReloadReceipt.deferred === 0 &&
				mcpReloadReceipt.failed.length === 0));
	const mcpReloaded = Boolean(mcpReloadReceipt && mcpReloadReceipt.reloaded > 0);
	const effectiveReloaded =
		errors.length === 0 && !pendingReload && !mcpMatchedZero && (mcpReloaded || loaderReloaded);
	return {
		reloaded: effectiveReloaded,
		pendingReload,
		...(matchedSessions !== undefined ? { matchedSessions } : {}),
		...(errors.length > 0 ? { reloadError: errors.join("; ") } : {}),
		...(mcpReloadReceipt ? { mcpReloadReceipt } : {}),
		...(failedReloadItems.length > 0 ? { failedReloadItems } : {}),
	};
}

function makeFailure(
	target: ResolvedProposalTarget,
	error: Extract<AppliedProposalResult, { applied: false }>["error"],
	message: string,
	extra?: Partial<Extract<AppliedProposalResult, { applied: false }>>,
): AppliedProposalResult {
	return {
		applied: false,
		error,
		errorCode: error,
		message,
		targetId: target.targetId,
		proposalType: target.proposalType,
		reloaded: false,
		pendingReload: false,
		...extra,
	};
}

async function finalizeAppliedMutation(
	verified: ResolvedProposalTarget,
	scope: PluginScope,
	mutation: MutationOutcome,
	deps: ApplyProposalDeps,
): Promise<AppliedProposalResult> {
	if (!mutation.applied) {
		return makeFailure(
			verified,
			mutation.failureCode ?? "APPLY_FAILED",
			mutation.failureMessage ?? `Mutation for "${verified.targetId}" did not apply.`,
			{ ...(mutation.failedItems ? { failedItems: mutation.failedItems } : {}), receipt: mutation.receipt },
		);
	}
	const effectiveScope = mutation.effectiveScope ?? scope;
	const reloadCwd = effectiveScope === "project" ? (mutation.effectiveProjectCwd ?? deps.cwd) : undefined;
	if (deps.signal?.aborted) {
		return {
			applied: true,
			targetId: verified.targetId,
			proposalType: verified.proposalType,
			scope: effectiveScope,
			reloaded: false,
			pendingReload: true,
			reloadError: "Cancelled before hot reload completed",
			...(mutation.sourceOrigin ? { sourceOrigin: mutation.sourceOrigin } : {}),
			...(mutation.bundleSha256 ? { bundleSha256: mutation.bundleSha256 } : {}),
			...(mutation.failedItems ? { failedItems: mutation.failedItems } : {}),
			readyTools: [...(deps.getRegisteredTools?.() ?? [])],
			readySkills: [...(deps.getLoadedSkills?.() ?? [])],
			receipt: mutation.receipt,
		};
	}
	const reload = await runSameTurnHotReload(deps, reloadCwd);
	const mergedFailed = [...(mutation.failedItems ?? []), ...(reload.failedReloadItems ?? [])];
	return {
		applied: true,
		targetId: verified.targetId,
		proposalType: verified.proposalType,
		scope: effectiveScope,
		reloaded: reload.reloaded,
		pendingReload: reload.pendingReload,
		...(reload.matchedSessions !== undefined ? { matchedSessions: reload.matchedSessions } : {}),
		...(reload.reloadError ? { reloadError: reload.reloadError } : {}),
		...(mergedFailed.length > 0 ? { failedItems: mergedFailed } : {}),
		...(reload.mcpReloadReceipt ? { mcpReloadReceipt: reload.mcpReloadReceipt } : {}),
		...(mutation.sourceOrigin ? { sourceOrigin: mutation.sourceOrigin } : {}),
		...(mutation.bundleSha256 ? { bundleSha256: mutation.bundleSha256 } : {}),
		readyTools: [...(deps.getRegisteredTools?.() ?? [])],
		readySkills: [...(deps.getLoadedSkills?.() ?? [])],
		receipt: mutation.receipt,
	};
}

/** Executes the approved mutation atomically after re-validating whitelist, binding digest, and abort state, then reports honest hot-reload status. */
export async function applyApprovedResourceProposal(
	target: ResolvedProposalTarget,
	effect: ContextualDecisionEffect,
	deps: ApplyProposalDeps,
): Promise<AppliedProposalResult> {
	if (deps.signal?.aborted) {
		return makeFailure(target, "CANCELLED", `Proposal "${target.targetId}" was cancelled before commit.`, {
			cancelled: true,
		});
	}
	const revalidated = resolveTrustedProposalTarget(
		deps.agentDir,
		deps.cwd,
		target.proposalType,
		target.targetId,
		{ projectTrusted: deps.projectTrusted, localAgPluginsDir: deps.localAgPluginsDir },
	);
	const match = revalidated.ok
		? targetFingerprintMatches(target, revalidated.target)
		: { ok: false, drift: false };
	if (!revalidated.ok || !match.ok) {
		return makeFailure(
			target,
			match.drift ? "APPROVAL_BINDING_DRIFT" : "UNTRUSTED_PROPOSAL_TARGET",
			revalidated.ok
				? `Target "${target.targetId}" changed between approval and execution; please re-preview.`
				: revalidated.error,
			match.drift ? { requiresRePreview: true } : undefined,
		);
	}
	const verified = revalidated.target;
	const scope: PluginScope =
		effect === "resource_install_project" || effect === "resource_enable_project" ? "project" : "global";
	let mutation: MutationOutcome;
	try {
		mutation = await executeVerifiedMutation(verified, scope, deps);
	} catch (err) {
		if (err instanceof NshHostError && err.code === "CANCELLED") {
			return makeFailure(verified, "CANCELLED", err.message, { cancelled: true });
		}
		if (err instanceof NshHostError && err.code === "APPROVAL_BINDING_DRIFT") {
			return makeFailure(verified, "APPROVAL_BINDING_DRIFT", err.message, { requiresRePreview: true });
		}
		throw err;
	}
	return finalizeAppliedMutation(verified, scope, mutation, deps);
}
