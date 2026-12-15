import type {
	ContextBreakdown,
	ContextCategoryId,
	ContextSegmentInfo,
	ContextUsageInfo,
	SessionAssistantMessage,
	SessionMessage,
	SessionToolCall,
} from "@drone/shared";
import { estimateSegmentTokens } from "../../session/context-segments";
import type { ContextBreakdownItem, ContextBreakdownSegment, ContextUsageSnapshot } from "../types";
import { applyResolvedContextWindow } from "./session-context-window";

type BucketKey = ContextBreakdownSegment["key"];

interface BucketSpec {
	readonly key: BucketKey;
	readonly labelZh: string;
	readonly labelEn: string;
}

interface BucketAccumulator {
	tokens: number;
	itemCount: number;
	items: ContextBreakdownItem[];
	omittedCount: number;
	omittedTokens: number;
}

const BUCKET_SPECS: readonly BucketSpec[] = [
	{ key: "system", labelZh: "系统提示与指令", labelEn: "System & Instructions" },
	{ key: "tools", labelZh: "工具", labelEn: "Tools" },
	{ key: "skills", labelZh: "技能", labelEn: "Skills" },
	{ key: "memory", labelZh: "记忆与知识", labelEn: "Memory & Knowledge" },
	{ key: "files", labelZh: "工作区文件与附件", labelEn: "Files & Attachments" },
	{ key: "history", labelZh: "对话历史", labelEn: "Conversation History" },
];

const CATEGORY_TO_BUCKET: Partial<Record<ContextCategoryId, Exclude<BucketKey, "files">>> = {
	system: "system",
	instructions: "system",
	skills: "skills",
	builtinTools: "tools",
	extensionTools: "tools",
	mcpTools: "tools",
	tools: "tools",
	memory: "memory",
	user: "history",
	assistant: "history",
	summary: "history",
};

function isFileSegment(segment: ContextSegmentInfo): boolean {
	return segment.kind === "file" || (segment.images ?? 0) > 0;
}

function emptyBucket(): BucketAccumulator {
	return { tokens: 0, itemCount: 0, items: [], omittedCount: 0, omittedTokens: 0 };
}

function toBreakdownItem(segment: ContextSegmentInfo): ContextBreakdownItem {
	return {
		id: segment.id,
		label: segment.label,
		tokens: Math.max(0, segment.tokens),
		kind: segment.kind,
	};
}

function finalizeBucketItems(key: BucketKey, acc: BucketAccumulator): ContextBreakdownItem[] {
	const sorted = [...acc.items].sort((a, b) => b.tokens - a.tokens);
	if (acc.omittedCount > 0) {
		sorted.push({
			id: `${key}-omitted`,
			label: `其余 ${acc.omittedCount} 项`,
			tokens: acc.omittedTokens,
			kind: "omitted",
		});
	}
	return sorted;
}

function aggregateBreakdown(
	breakdown: ContextBreakdown | null,
	usedTokens: number,
	maxTokens: number,
): readonly ContextBreakdownSegment[] | undefined {
	if (!breakdown?.categories?.length) return undefined;

	const totals: Record<BucketKey, BucketAccumulator> = {
		system: emptyBucket(),
		tools: emptyBucket(),
		skills: emptyBucket(),
		memory: emptyBucket(),
		files: emptyBucket(),
		history: emptyBucket(),
	};

	for (const category of breakdown.categories) {
		const bucket = CATEGORY_TO_BUCKET[category.id];
		if (!bucket) continue;

		let fileTokens = 0;
		let fileCount = 0;
		for (const seg of category.segments) {
			if (isFileSegment(seg)) {
				fileTokens += Math.max(0, seg.tokens);
				fileCount += 1;
				totals.files.items.push(toBreakdownItem(seg));
			} else {
				totals[bucket].items.push(toBreakdownItem(seg));
			}
		}

		totals.files.tokens += fileTokens;
		totals.files.itemCount += fileCount;

		const remainingTokens = Math.max(0, category.tokens - fileTokens);
		const omittedCount = category.omitted?.count ?? 0;
		const remainingItems = Math.max(0, category.segments.length - fileCount) + omittedCount;
		totals[bucket].tokens += remainingTokens;
		totals[bucket].itemCount += remainingItems;
		if (omittedCount > 0) {
			totals[bucket].omittedCount += omittedCount;
			totals[bucket].omittedTokens += Math.max(0, category.omitted?.tokens ?? 0);
		}
	}

	const denom = maxTokens > 0 ? maxTokens : usedTokens;
	const segments: ContextBreakdownSegment[] = [];
	for (const spec of BUCKET_SPECS) {
		const acc = totals[spec.key];
		if (acc.tokens <= 0) continue;
		const ratio = denom > 0 ? Math.min(1, acc.tokens / denom) : 0;
		const items = finalizeBucketItems(spec.key, acc);
		segments.push({
			key: spec.key,
			labelZh: spec.labelZh,
			labelEn: spec.labelEn,
			tokens: acc.tokens,
			ratio,
			...(acc.itemCount > 0 ? { itemCount: acc.itemCount } : {}),
			...(items.length > 0 ? { items } : {}),
		});
	}

	return segments.length > 0 ? segments : undefined;
}

export function mapContextUsageWithBreakdown(
	usage: ContextUsageInfo | null,
	breakdown: ContextBreakdown | null,
): ContextUsageSnapshot {
	const usedTokens = (usage?.tokens && usage.tokens > 0 ? usage.tokens : breakdown?.usedTokens) ?? 0;
	const maxTokens =
		(usage?.contextWindow && usage.contextWindow > 0 ? usage.contextWindow : breakdown?.contextWindow) ?? 0;
	const ratio =
		usage?.percent != null && usage.percent > 0
			? usage.percent / 100
			: maxTokens > 0
				? Math.min(1, usedTokens / maxTokens)
				: 0;
	const segments = aggregateBreakdown(breakdown, usedTokens, maxTokens);
	return segments ? { usedTokens, maxTokens, ratio, breakdown: segments } : { usedTokens, maxTokens, ratio };
}

const HISTORY_IMAGE_TOKENS = 1_600;
const HISTORY_LABEL_MAX = 60;
const HISTORY_ITEM_LIMIT = 150;
const DEFAULT_PERSISTED_MAX_TOKENS = 200_000;

function clipHistoryLabel(text: string): string {
	return text.replaceAll(/\s+/gu, " ").trim().slice(0, HISTORY_LABEL_MAX);
}

function extractAssistantUsageTokens(msg: SessionAssistantMessage): { total: number; nonCache: number } {
	const u = msg.usage;
	if (!u) return { total: 0, nonCache: 0 };
	const input = Number.isFinite(u.input) && u.input > 0 ? u.input : 0;
	const output = Number.isFinite(u.output) && u.output > 0 ? u.output : 0;
	const cacheRead = u.cacheRead && Number.isFinite(u.cacheRead) && u.cacheRead > 0 ? u.cacheRead : 0;
	const cacheWrite = u.cacheWrite && Number.isFinite(u.cacheWrite) && u.cacheWrite > 0 ? u.cacheWrite : 0;
	const nonCache = Math.round(input + output + cacheWrite);
	return { total: Math.round(nonCache + cacheRead), nonCache };
}

function estimateToolTokens(tools: readonly SessionToolCall[] | undefined): number {
	if (!tools?.length) return 0;
	let total = 0;
	for (const tool of tools) {
		total +=
			estimateSegmentTokens(tool.name) +
			estimateSegmentTokens(tool.args) +
			estimateSegmentTokens(tool.output) +
			(tool.diff ? estimateSegmentTokens(tool.diff) : 0);
	}
	return total;
}

function estimatePersistedMessage(
	msg: SessionMessage,
	index: number,
): { item: ContextBreakdownItem | null; reportedTotal: number; nonCacheTotal: number } {
	if (msg.role === "user") {
		const tokens =
			estimateSegmentTokens(msg.text) +
			estimateToolTokens(msg.tools) +
			(msg.images?.length ?? 0) * HISTORY_IMAGE_TOKENS;
		const item =
			tokens > 0
				? {
						id: msg.entryId ?? `history-user-${index}`,
						label: clipHistoryLabel(msg.text) || "用户消息",
						tokens,
						kind: "user",
					}
				: null;
		return { item, reportedTotal: 0, nonCacheTotal: 0 };
	}
	if (msg.role === "assistant") {
		const { total: reportedTotal, nonCache: nonCacheTotal } = extractAssistantUsageTokens(msg);
		const estimated =
			estimateSegmentTokens(msg.text) +
			estimateSegmentTokens(msg.thinking) +
			estimateToolTokens(msg.tools) +
			(msg.images?.length ?? 0) * HISTORY_IMAGE_TOKENS;
		const tokens = estimated > 0 ? estimated : nonCacheTotal > 0 ? nonCacheTotal : reportedTotal;
		const label = clipHistoryLabel(msg.text || msg.thinking || msg.tools?.[0]?.name || "") || "助手回复";
		const item =
			tokens > 0
				? { id: msg.entryId ?? `history-assistant-${index}`, label, tokens, kind: "assistant" }
				: null;
		return { item, reportedTotal, nonCacheTotal };
	}
	if (msg.role === "image") {
		const tokens = (msg.images?.length ?? 0) * HISTORY_IMAGE_TOKENS;
		const item =
			tokens > 0
				? { id: `history-image-${index}`, label: `图片 (${msg.images.length})`, tokens, kind: "file" }
				: null;
		return { item, reportedTotal: 0, nonCacheTotal: 0 };
	}
	const text =
		msg.role === "subagent"
			? msg.runs.map((r) => `${r.agent ?? ""} ${r.task ?? ""} ${r.statusText ?? ""}`).join("\n")
			: JSON.stringify(msg.proposal ?? "");
	const tokens = estimateSegmentTokens(text);
	const label =
		msg.role === "subagent" ? clipHistoryLabel(msg.runs[0]?.agent || "") || "子助手结果" : "助手提议";
	const id = msg.role === "subagent" ? `history-subagent-${index}` : `history-proposal-${index}`;
	return {
		item: tokens > 0 ? { id, label, tokens, kind: "assistant" } : null,
		reportedTotal: 0,
		nonCacheTotal: 0,
	};
}

function resolvePersistedUsedTokens(
	estimatedTotal: number,
	lastReportedTotal: number,
	lastNonCacheTotal: number,
	safeMax: number,
): number {
	if (lastReportedTotal > 0 && lastReportedTotal <= safeMax) return lastReportedTotal;
	if (lastReportedTotal > safeMax) {
		const saneNonCache = lastNonCacheTotal > 0 && lastNonCacheTotal <= safeMax ? lastNonCacheTotal : 0;
		const candidate = Math.max(estimatedTotal, saneNonCache);
		return candidate > 0 ? Math.min(safeMax, candidate) : safeMax;
	}
	return estimatedTotal;
}

export function buildPersistedHistoryContextUsage(
	rawMessages: readonly SessionMessage[],
	maxTokens = DEFAULT_PERSISTED_MAX_TOKENS,
): ContextUsageSnapshot {
	const safeMax =
		Number.isFinite(maxTokens) && maxTokens > 0 ? Math.round(maxTokens) : DEFAULT_PERSISTED_MAX_TOKENS;
	if (!rawMessages.length) return { usedTokens: 0, maxTokens: safeMax, ratio: 0 };

	const collected: ContextBreakdownItem[] = [];
	let estimatedTotal = 0;
	let lastReportedTotal = 0;
	let lastNonCacheTotal = 0;
	for (let i = 0; i < rawMessages.length; i += 1) {
		const msg = rawMessages[i];
		if (!msg) continue;
		const { item, reportedTotal, nonCacheTotal } = estimatePersistedMessage(msg, i);
		if (item) {
			collected.push(item);
			estimatedTotal += item.tokens;
		}
		if (reportedTotal > 0) {
			lastReportedTotal = reportedTotal;
			lastNonCacheTotal = nonCacheTotal;
		}
	}

	const usedTokens = resolvePersistedUsedTokens(
		estimatedTotal,
		lastReportedTotal,
		lastNonCacheTotal,
		safeMax,
	);
	if (usedTokens <= 0) return { usedTokens: 0, maxTokens: safeMax, ratio: 0 };

	const hidden = collected.slice(0, Math.max(0, collected.length - HISTORY_ITEM_LIMIT));
	const shown = collected.slice(-HISTORY_ITEM_LIMIT).sort((a, b) => b.tokens - a.tokens);
	if (hidden.length > 0) {
		shown.push({
			id: "history-omitted",
			label: `其余 ${hidden.length} 项`,
			tokens: hidden.reduce((sum, item) => sum + item.tokens, 0),
			kind: "omitted",
		});
	}

	const ratio = Math.min(1, usedTokens / safeMax);
	return {
		usedTokens,
		maxTokens: safeMax,
		ratio,
		breakdown: [
			{
				key: "history",
				labelZh: "对话历史",
				labelEn: "Conversation History",
				tokens: usedTokens,
				ratio,
				itemCount: collected.length,
				items: shown,
			},
		],
	};
}

export interface ContextUsageSessionReader {
	getContextUsage(sessionId: string): Promise<ContextUsageInfo | null>;
	getContextBreakdown?(sessionId: string): Promise<ContextBreakdown>;
	listActiveSessionRuntime?(): readonly { sessionId: string }[];
	listAllSessions?(): Promise<readonly { sessionId: string }[]>;
	findSessionMeta?(sessionId: string): Promise<{ sessionId: string } | undefined>;
	peekSessionMessages?(sessionId: string): Promise<SessionMessage[] | null>;
	getSessionMessages?(sessionId: string): Promise<SessionMessage[]>;
}

export async function readLiveContextUsage(
	sessions: ContextUsageSessionReader,
	sessionId: string,
	resolveMaxTokens?: () => Promise<number | undefined>,
): Promise<ContextUsageSnapshot> {
	const [usage, breakdown, resolvedMax] = await Promise.all([
		sessions.getContextUsage(sessionId),
		sessions.getContextBreakdown?.(sessionId).catch(() => null) ?? Promise.resolve(null),
		resolveMaxTokens?.().catch(() => undefined) ?? Promise.resolve(undefined),
	]);
	return applyResolvedContextWindow(mapContextUsageWithBreakdown(usage, breakdown), resolvedMax);
}

export async function resolveSessionContextUsage(
	sessions: ContextUsageSessionReader,
	sessionId: string,
	resolveMaxTokens?: () => Promise<number | undefined>,
): Promise<ContextUsageSnapshot> {
	const getMax = () => resolveMaxTokens?.().catch(() => undefined) ?? Promise.resolve(undefined);
	const isActive = sessions.listActiveSessionRuntime?.().some((r) => r.sessionId === sessionId) ?? false;
	if (isActive) {
		try {
			return await readLiveContextUsage(sessions, sessionId, resolveMaxTokens);
		} catch (error) {
			const peeked = await sessions.peekSessionMessages?.(sessionId).catch(() => null);
			if (peeked) return buildPersistedHistoryContextUsage(peeked, await getMax());
			throw error;
		}
	}

	if (sessions.peekSessionMessages) {
		const peeked = await sessions.peekSessionMessages(sessionId).catch(() => null);
		if (peeked !== null) return buildPersistedHistoryContextUsage(peeked, await getMax());
	}

	const exists = sessions.findSessionMeta
		? Boolean(await sessions.findSessionMeta(sessionId).catch(() => undefined))
		: Boolean((await sessions.listAllSessions?.().catch(() => []))?.some((m) => m.sessionId === sessionId));
	if (exists) {
		const fallback = !sessions.peekSessionMessages
			? ((await sessions.getSessionMessages?.(sessionId).catch(() => [])) ?? [])
			: [];
		return buildPersistedHistoryContextUsage(fallback, await getMax());
	}

	return readLiveContextUsage(sessions, sessionId, resolveMaxTokens);
}
