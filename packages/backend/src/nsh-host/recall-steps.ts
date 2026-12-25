import type { ContextRecall } from "@drone/shared";
import { cleanRecallTitles, isNoisyRecallText } from "@gyoungwe/drone-contracts/recall-filter";
import { CAPABILITY_LOADED_TYPE } from "../session/custom-entries";
import type { ProcessTraceStep as Step } from "./client-types";
import { sanitizeErrorMessage } from "./hardening";

export const cleanTraceText = (text: string) =>
	sanitizeErrorMessage(text)
		.replaceAll(/[\r\n\0]/g, " ")
		.replaceAll(/(?:[A-Za-z]:[\\/]|\/(?:Users|home|private|tmp)\/)[^\s]+/gi, "[本地路径]")
		.slice(0, 160);

export function recallSteps(recall: ContextRecall): Step[] {
	const steps: Step[] = [];
	const degraded = recall.degradedToLexical === true || recall.recallRerank?.degradedToLexical === true;
	const topReason =
		typeof recall.embeddingUnavailableReason === "string"
			? cleanTraceText(recall.embeddingUnavailableReason).trim()
			: "";
	const rerankReason =
		typeof recall.recallRerank?.embeddingUnavailableReason === "string"
			? cleanTraceText(recall.recallRerank.embeddingUnavailableReason).trim()
			: "";
	const reason = topReason || rerankReason;
	const degradationFields = degraded
		? { degradedToLexical: true as const, ...(reason ? { embeddingUnavailableReason: reason } : {}) }
		: {};
	const rawTitles = recall.memoryTitles ?? [];
	const memoryTitles = cleanRecallTitles(
		rawTitles.filter((title) => !isNoisyRecallText(title)).map((title) => cleanTraceText(title)),
	);
	const memoryCount =
		rawTitles.length > 0 ? memoryTitles.length : recall.durableCount + recall.observationCount;
	if (memoryCount > 0)
		steps.push({
			id: "memory",
			kind: "memory",
			label: "召回记忆",
			status: "done",
			sourceCount: memoryCount,
			sources: memoryTitles.map((title) => ({ title })),
			...degradationFields,
		});
	const seenPaths = new Set<string>();
	const knowledgeSources: Array<NonNullable<Step["sources"]>[number]> = [];
	for (const { title, path } of recall.knowledgeItems ?? []) {
		const safePath =
			!/^(?:[\\/]|\w:)|\.\.|[\0\r\n]/.test(path) && cleanTraceText(path) === path ? path : undefined;
		const cleanTitle = cleanTraceText(title).trim();
		const key = safePath ?? cleanTitle;
		if (!key || seenPaths.has(key)) continue;
		seenPaths.add(key);
		knowledgeSources.push({ title: cleanTitle || safePath || "", ...(safePath ? { path: safePath } : {}) });
	}
	const knowledgeCount =
		(recall.knowledgeItems?.length ?? 0) > 0 ? knowledgeSources.length : recall.knowledgeCount;
	if (knowledgeCount > 0)
		steps.push({
			id: "knowledge",
			kind: "knowledge",
			label: "读取知识库",
			status: "done",
			sourceCount: knowledgeCount,
			sources: knowledgeSources,
			...degradationFields,
		});
	if (degraded && steps.length === 0)
		steps.push({
			id: "memory",
			kind: "memory",
			label: "关键词检索",
			status: "done",
			sourceCount: 0,
			...degradationFields,
		});
	return steps;
}

const CAP_KINDS = new Set(["skill", "connector", "extension-tool", "mcp"]);
const isCapToken = (v: unknown): v is string =>
	typeof v === "string" && /^[\p{L}\p{N}_.@-]{1,80}$/u.test(v) && cleanTraceText(v) === v;

export function capabilityStep(entry: unknown): Step | undefined {
	if (!entry || typeof entry !== "object") return;
	const { customType, data } = entry as { customType?: unknown; data?: unknown };
	if (customType !== CAPABILITY_LOADED_TYPE || !data || typeof data !== "object") return;
	const { v, turnId, kind, name, source, count, status } = data as Record<string, unknown>;
	if (
		v !== 1 ||
		!isCapToken(turnId) ||
		!isCapToken(name) ||
		!isCapToken(source) ||
		!isCapToken(kind) ||
		!CAP_KINDS.has(kind) ||
		typeof count !== "number" ||
		!Number.isSafeInteger(count) ||
		count < 1 ||
		(status !== "running" && status !== "done" && status !== "error")
	)
		return;
	return {
		id: ["cap", turnId, kind, source, name].join(":"),
		kind: "tool",
		label: name,
		status,
		capability: { kind, name, source, count },
	};
}
