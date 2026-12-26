import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { SessionMessage } from "@drone/shared";
import { redactSecrets } from "@gyoungwe/drone-contracts";
import type { SubBotReceipt, SubBotReceiptArtifact } from "@gyoungwe/drone-contracts/nsh-protocol";
import { areSameProjectPathsSync } from "../project/project-path";
import {
	childWakeupEntries,
	commentRefEntries,
	dispatchResultEntries,
	receiptEntries,
} from "../session/custom-entries";
import type { ChatMessage, SubagentHandoffSnapshot } from "./client-types";
import {
	asRec,
	asStr,
	isMarkedIsolated,
	stripBoardControlChars,
} from "./handlers/research-plans-board-project";
import { hasUnsafeControlChars, unwrapLocalFileUri } from "./handlers/workspace-path-resolve";
import { resolveSubagentRoleName } from "./subagent-snapshot";

export const UNREPORTED_SUMMARY = "已结束，未提交正式回执";
export const WAKEUP_USER_MESSAGE_RE = /^Child run (run-[A-Za-z0-9_-]+) settled with outcome ([a-z_]+)\./;

const WAKEUP_OUTCOME_LABELS: Record<string, string> = {
	succeeded: "已完成",
	completed: "已完成",
	all_settled: "全部完成",
	failed: "执行失败",
	blocked: "等待输入",
	needs_input: "等待输入",
	cancelled: "已取消",
	aborted: "已取消",
	timeout: "等待超时",
	stopped_without_report: "未提交回执",
};

export function formatWakeupNotice(runId: string, outcome: string): string {
	const label = WAKEUP_OUTCOME_LABELS[outcome] ?? outcome;
	return `子助手回执已送达（${runId} · ${label}），已自动唤醒主助手汇总`;
}

export function isChildWakeupMarker(message: SessionMessage): boolean {
	return childWakeupEntries.has(message);
}

export function resolveWakeupNotice(message: SessionMessage): string | undefined {
	const details = childWakeupEntries.get(message);
	if (details) {
		const targetId = details.runId ?? details.batchId ?? details.key;
		const outcome = details.outcome ?? (details.kind === "batch" ? "all_settled" : "succeeded");
		return formatWakeupNotice(targetId, outcome);
	}
	if (message.role === "user") {
		const wakeup = WAKEUP_USER_MESSAGE_RE.exec(message.text.trimStart());
		if (wakeup?.[1] && wakeup[2]) return formatWakeupNotice(wakeup[1], wakeup[2]);
	}
	return undefined;
}

export function isReceiptMarker(message: SessionMessage): boolean {
	return receiptEntries.has(message) || dispatchResultEntries.has(message) || commentRefEntries.has(message);
}

const FORMAT_CHARS_RE = /\p{Cf}/gu;

export function sanitizeReceiptText(value: unknown, max = 1200): string | undefined {
	const text = asStr(value);
	if (!text) return undefined;
	const cleaned = stripBoardControlChars(text).replaceAll(FORMAT_CHARS_RE, "").trim();
	if (!cleaned) return undefined;
	const redacted = redactSecrets(cleaned, undefined, "[redacted]", { highEntropy: false });
	if (redacted.length <= max) return redacted;
	const end = redacted.charCodeAt(max - 1);
	const cut = end >= 0xd800 && end <= 0xdbff ? max - 1 : max;
	return redacted.slice(0, cut).trim();
}

function normalizeArtifactPath(rawPath: string): string | undefined {
	if (
		!rawPath ||
		rawPath.length > 500 ||
		stripBoardControlChars(rawPath) !== rawPath ||
		hasUnsafeControlChars(rawPath) ||
		/[\r\n\t\p{Cf}]/u.test(rawPath)
	) {
		return undefined;
	}
	const isFileUri = /^file:/i.test(rawPath);
	let candidate: string;
	if (isFileUri) {
		try {
			candidate = unwrapLocalFileUri(rawPath);
		} catch {
			return undefined;
		}
		if (
			!candidate ||
			candidate.length > 500 ||
			stripBoardControlChars(candidate) !== candidate ||
			hasUnsafeControlChars(candidate) ||
			/[\r\n\t\p{Cf}]/u.test(candidate)
		) {
			return undefined;
		}
		const hasBadColon =
			process.platform === "win32" && isAbsolute(candidate)
				? /^[A-Za-z]:[\\/]/.test(candidate)
					? candidate.slice(2).includes(":")
					: true
				: candidate.includes(":");
		if (hasBadColon || candidate.split(/[\\/]/).includes("..")) return undefined;
	} else {
		if (/[:\\%?#]/u.test(rawPath) || rawPath.split("/").includes("..")) return undefined;
		candidate = rawPath;
		while (candidate.startsWith("./")) candidate = candidate.slice(2);
		if (!candidate) return undefined;
	}
	return candidate;
}

export function validateReceiptArtifact(value: unknown, cwd: string): SubBotReceiptArtifact[] {
	const rec = asRec(value);
	const rawPath = asStr(rec?.path);
	if (!rawPath || !isAbsolute(cwd)) return [];
	const candidate = normalizeArtifactPath(rawPath);
	if (!candidate) return [];
	try {
		const root = realpathSync(cwd);
		const target = realpathSync(isAbsolute(candidate) ? candidate : join(root, candidate));
		const local = relative(root, target);
		const parts = local.split(sep);
		if (!local || isAbsolute(local) || parts.some((part) => !part || part.startsWith("."))) return [];
		if (!statSync(target).isFile()) return [];
		const kind = sanitizeReceiptText(rec?.kind, 80);
		const summary = sanitizeReceiptText(rec?.summary, 240);
		return [
			{
				path: parts.join("/"),
				...(kind ? { kind } : {}),
				...(summary ? { summary } : {}),
			},
		];
	} catch {
		return [];
	}
}

export function buildReceiptKey(
	parentSessionId: string,
	runId: string | undefined,
	handoffId: string | undefined,
	legacyUniqueChildId?: string,
): string | undefined {
	if (runId) return [parentSessionId, runId, handoffId ?? ""].map(encodeURIComponent).join(":");
	if (legacyUniqueChildId) {
		return ["legacy", parentSessionId, legacyUniqueChildId].map(encodeURIComponent).join(":");
	}
	return undefined;
}

export function receiptSnapshot(receipt: SubBotReceipt): SubagentHandoffSnapshot {
	const { runId, childSessionId, botId, botDisplayName, revision, summary, verdict, outcome } = receipt;
	return {
		receipt,
		...(runId ? { runId } : {}),
		childSessionId,
		botId,
		roleName: botDisplayName,
		title: botDisplayName,
		revision,
		summary,
		...(verdict ? { verdict } : {}),
		status: outcome === "blocked" ? "blocked" : outcome === "succeeded" ? "completed" : "failed",
		artifactCount: receipt.artifacts.length,
		stepCount: 0,
		readOnly: true,
		childMessages: [],
	};
}

function isValidOutcome(value: unknown): value is SubBotReceipt["outcome"] {
	return value === "succeeded" || value === "failed" || value === "cancelled" || value === "blocked";
}

function parseScientificVerdict(value: unknown): SubBotReceipt["scientificVerdict"] {
	switch (value) {
		case "signal_detected":
		case "no_signal_detected":
		case "not_tested":
		case "not_applicable":
			return value;
		default:
			return undefined;
	}
}

function parseReceiptCore(data: Record<string, unknown>, parentSessionId: string, cwd: string) {
	if (
		data.v !== 1 ||
		data.parentSessionId !== parentSessionId ||
		typeof data.cwd !== "string" ||
		!areSameProjectPathsSync(data.cwd, cwd) ||
		isMarkedIsolated(data)
	) {
		return undefined;
	}
	const runId = asStr(data.runId) ?? "";
	const childSessionId = asStr(data.childSessionId);
	const botId = asStr(data.botId);
	const handoffId = asStr(data.handoffId);
	const legacyChild = data.legacyUniqueChild === true ? childSessionId : undefined;
	const { revision, createdAt, outcome } = data;
	if (
		(!runId && !legacyChild) ||
		!childSessionId ||
		childSessionId === parentSessionId ||
		!botId ||
		typeof revision !== "number" ||
		!Number.isSafeInteger(revision) ||
		revision < 0 ||
		typeof createdAt !== "number" ||
		!Number.isFinite(createdAt) ||
		createdAt <= 0 ||
		!isValidOutcome(outcome)
	) {
		return undefined;
	}
	const isUnreported = data.isUnreported === true;
	if (!isUnreported && !handoffId && !legacyChild) return undefined;
	const receiptKey = buildReceiptKey(parentSessionId, runId || undefined, handoffId, legacyChild);
	if (!receiptKey) return undefined;
	return { receiptKey, runId, childSessionId, botId, handoffId, revision, createdAt, outcome, isUnreported };
}

/** Unified SubBotReceipt -> ChatMessage mapper shared by live projection and historical replay. */
export function projectReceiptRow(
	value: unknown,
	parentSessionId: string,
	cwd: string,
): ChatMessage | undefined {
	const data = asRec(value);
	const core = data ? parseReceiptCore(data, parentSessionId, cwd) : undefined;
	if (!data || !core) return undefined;
	const explicitDisplay = sanitizeReceiptText(data.botDisplayName, 200);
	const fallbackDisplay = sanitizeReceiptText(resolveSubagentRoleName(core.botId), 200) ?? "子助手";
	const verdict = sanitizeReceiptText(data.verdict, 64);
	const scientificVerdict = parseScientificVerdict(data.scientificVerdict);
	const subject = sanitizeReceiptText(data.subject, 240);
	const body = sanitizeReceiptText(data.body, 16000);
	const receipt: SubBotReceipt = {
		receiptKey: core.receiptKey,
		parentSessionId,
		runId: core.runId,
		...(core.handoffId ? { handoffId: core.handoffId } : {}),
		...(asStr(data.dispatchId) ? { dispatchId: asStr(data.dispatchId) } : {}),
		...(asStr(data.parentMessageId) ? { parentMessageId: asStr(data.parentMessageId) } : {}),
		childSessionId: core.childSessionId,
		botId: core.botId,
		botDisplayName: explicitDisplay ?? fallbackDisplay,
		revision: core.revision,
		createdAt: core.createdAt,
		outcome: core.outcome,
		...(verdict ? { verdict } : {}),
		...(scientificVerdict ? { scientificVerdict } : {}),
		...(subject ? { subject } : {}),
		summary: core.isUnreported ? UNREPORTED_SUMMARY : (sanitizeReceiptText(data.summary) ?? ""),
		...(body ? { body } : {}),
		artifacts: Array.isArray(data.artifacts)
			? data.artifacts.slice(0, 20).flatMap((item) => validateReceiptArtifact(item, cwd))
			: [],
		isUnreported: core.isUnreported,
		verification: data.verification === "signed" ? "signed" : "unverified",
	};
	return {
		id: core.receiptKey,
		role: "assistant",
		content: "",
		createdAt: core.createdAt,
		subagentHandoff: receiptSnapshot(receipt),
	};
}

function shouldReplaceReceipt(existing: SubBotReceipt, incoming: SubBotReceipt): boolean {
	if (incoming.revision !== existing.revision) return incoming.revision > existing.revision;
	if (existing.isUnreported && !incoming.isUnreported) return true;
	if (!existing.isUnreported && incoming.isUnreported) return false;
	if (existing.outcome === "blocked" && incoming.outcome !== "blocked") return true;
	return false;
}

function insertReceiptRowsStably(baseRows: ChatMessage[], receipts: ChatMessage[]): ChatMessage[] {
	const out = [...baseRows];
	const ordered = [...receipts].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	for (const receiptRow of ordered) {
		const anchorId = receiptRow.subagentHandoff?.receipt?.parentMessageId;
		const anchorIdx = anchorId ? out.findIndex((row) => row.id === anchorId) : -1;
		const startIdx = anchorIdx >= 0 ? anchorIdx + 1 : 0;
		let insertAt = out.length;
		for (let i = startIdx; i < out.length; i += 1) {
			const row = out[i];
			if (!row) continue;
			if (row.createdAt > 0 && row.createdAt > receiptRow.createdAt) {
				insertAt = i;
				break;
			}
		}
		out.splice(insertAt, 0, receiptRow);
	}
	return out;
}

export function mergeReplayedReceipts(
	rows: ChatMessage[],
	candidates: readonly ChatMessage[],
): ChatMessage[] {
	const byKey = new Map<string, ChatMessage>();
	for (const row of candidates) {
		const receipt = row.subagentHandoff?.receipt;
		if (!receipt) continue;
		const prev = byKey.get(row.id)?.subagentHandoff?.receipt;
		if (!prev || shouldReplaceReceipt(prev, receipt)) byKey.set(row.id, row);
	}
	if (!byKey.size) return rows;
	const receipts = [...byKey.values()];
	const projected = receipts
		.map((r) => r.subagentHandoff?.receipt)
		.filter((r): r is SubBotReceipt => Boolean(r));
	const filtered = rows.filter(
		(row) =>
			!projected.some((receipt) => {
				if (row.role === "system") {
					return Boolean(receipt.runId) && row.content.startsWith(`子助手回执已送达（${receipt.runId} · `);
				}
				const handoff = row.subagentHandoff;
				if (!handoff) return false;
				if (handoff.runId && receipt.runId) {
					return handoff.runId === receipt.runId && handoff.childSessionId === receipt.childSessionId;
				}
				return !handoff.runId && handoff.childSessionId === receipt.childSessionId;
			}),
	);
	return insertReceiptRowsStably(filtered, receipts);
}
