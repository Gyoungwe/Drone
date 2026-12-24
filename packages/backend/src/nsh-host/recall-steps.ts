import type { ContextRecall } from "@drone/shared";
import { cleanRecallTitles, isNoisyRecallText } from "@gyoungwe/drone-contracts/recall-filter";
import type { ProcessTraceStep as Step } from "./client-types";
import { sanitizeErrorMessage } from "./hardening";

export const cleanTraceText = (text: string) =>
	sanitizeErrorMessage(text)
		.replaceAll(/[\r\n\0]/g, " ")
		.replaceAll(/(?:[A-Za-z]:[\\/]|\/(?:Users|home|private|tmp)\/)[^\s]+/gi, "[本地路径]")
		.slice(0, 160);

export function recallSteps(recall: ContextRecall): Step[] {
	const steps: Step[] = [];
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
		});
	return steps;
}
