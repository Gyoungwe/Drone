import type {
	ContextBreakdown,
	ContextCategoryId,
	ContextSegmentInfo,
	ContextUsageInfo,
} from "@drone/shared";
import type { ContextBreakdownSegment, ContextUsageSnapshot } from "../types";

type BucketKey = ContextBreakdownSegment["key"];

interface BucketSpec {
	readonly key: BucketKey;
	readonly labelZh: string;
	readonly labelEn: string;
}

const BUCKET_SPECS: readonly BucketSpec[] = [
	{ key: "system", labelZh: "系统提示与指令", labelEn: "System & Instructions" },
	{ key: "tools", labelZh: "工具与技能", labelEn: "Tools & Skills" },
	{ key: "memory", labelZh: "记忆与知识", labelEn: "Memory & Knowledge" },
	{ key: "files", labelZh: "工作区文件与附件", labelEn: "Files & Attachments" },
	{ key: "history", labelZh: "对话历史", labelEn: "Conversation History" },
];

const CATEGORY_TO_BUCKET: Partial<Record<ContextCategoryId, Exclude<BucketKey, "files">>> = {
	system: "system",
	instructions: "system",
	skills: "tools",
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

function aggregateBreakdown(
	breakdown: ContextBreakdown | null,
	usedTokens: number,
	maxTokens: number,
): readonly ContextBreakdownSegment[] | undefined {
	if (!breakdown?.categories?.length) return undefined;

	const totals: Record<BucketKey, { tokens: number; itemCount: number }> = {
		system: { tokens: 0, itemCount: 0 },
		tools: { tokens: 0, itemCount: 0 },
		memory: { tokens: 0, itemCount: 0 },
		files: { tokens: 0, itemCount: 0 },
		history: { tokens: 0, itemCount: 0 },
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
			}
		}

		totals.files.tokens += fileTokens;
		totals.files.itemCount += fileCount;

		const remainingTokens = Math.max(0, category.tokens - fileTokens);
		const remainingItems = Math.max(0, category.segments.length - fileCount) + (category.omitted?.count ?? 0);
		totals[bucket].tokens += remainingTokens;
		totals[bucket].itemCount += remainingItems;
	}

	const denom = maxTokens > 0 ? maxTokens : usedTokens;
	const segments: ContextBreakdownSegment[] = [];
	for (const spec of BUCKET_SPECS) {
		const { tokens, itemCount } = totals[spec.key];
		if (tokens <= 0) continue;
		const ratio = denom > 0 ? Math.min(1, tokens / denom) : 0;
		segments.push({
			key: spec.key,
			labelZh: spec.labelZh,
			labelEn: spec.labelEn,
			tokens,
			ratio,
			...(itemCount > 0 ? { itemCount } : {}),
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
