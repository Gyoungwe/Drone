import type {
	ContextBreakdown,
	ContextCategoryId,
	ContextSegmentInfo,
	ContextUsageInfo,
} from "@drone/shared";
import type { ContextBreakdownItem, ContextBreakdownSegment, ContextUsageSnapshot } from "../types";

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
