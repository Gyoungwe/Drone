import { redactSecrets } from "@gyoungwe/drone-contracts";
import type { McpReloadReceipt, ResourceProposalApplyReceipt } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { AppliedProposalResult } from "./resource-proposal-apply";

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

/** Builds a sanitized `ResourceProposalApplyReceipt` from an `AppliedProposalResult`. */
export function buildProposalApplyReceipt(
	canonicalKey: string,
	applied: AppliedProposalResult,
	sessionId?: string,
	requestId?: string,
): ResourceProposalApplyReceipt {
	const safeFailed = applied.failedItems?.map((item) => ({
		name: sanitizeReceiptErrorText(item.name) || "item",
		error: sanitizeReceiptErrorText(item.error) || "failed",
	}));
	const base = {
		...(requestId ? { requestId } : {}),
		...(sessionId ? { sessionId } : {}),
		proposalId: canonicalKey,
		targetId: applied.targetId,
		proposalType: applied.proposalType,
		applied: applied.applied,
		reloaded: applied.reloaded,
		pendingReload: applied.pendingReload,
		...(safeFailed?.length ? { failedItems: safeFailed } : {}),
	};
	if (applied.applied) {
		const reloadError = applied.reloadError ? sanitizeReceiptErrorText(applied.reloadError) : undefined;
		return {
			...base,
			effectiveScope: applied.scope,
			...(applied.reloadSkippedByCancel ? { reloadSkippedByCancel: true } : {}),
			...(applied.matchedSessions !== undefined ? { matchedSessions: applied.matchedSessions } : {}),
			...(reloadError ? { reloadError } : {}),
			...(applied.sourceOrigin ? { sourceOrigin: applied.sourceOrigin } : {}),
			...(applied.bundleSha256 ? { bundleSha256: applied.bundleSha256 } : {}),
		};
	}
	return {
		...base,
		errorCode: applied.errorCode,
		message: sanitizeReceiptErrorText(applied.message) || applied.errorCode,
		...(applied.cancelled ? { cancelled: true } : {}),
		...(applied.requiresRePreview ? { requiresRePreview: true } : {}),
	};
}
