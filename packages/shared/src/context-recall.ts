/**
 * First-turn automatic context recall entry (`drone-context-recall`, emitted by backend memory harness
 * via `pi.appendEntry`): carries durable/observation memory counts, recalled memory titles, and related
 * knowledge-base note references so the UI renders them at the top of `ProcessBlock`.
 */
export const CONTEXT_RECALL_CUSTOM_TYPE = "drone-context-recall";

export interface ContextRecallKnowledgeItem {
	path: string;
	title: string;
}

export interface ContextRecall {
	durableCount: number;
	observationCount: number;
	knowledgeCount: number;
	memoryTitles: string[];
	knowledgeItems: ContextRecallKnowledgeItem[];
}

const MAX_ITEMS = 32;

const nonNegInt = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

const cleanString = (value: unknown, max: number): string | undefined => {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
};

/** Decodes a `drone-context-recall` payload; returns undefined if malformed or zero-hit. */
export function decodeContextRecall(details: unknown): ContextRecall | undefined {
	if (!details || typeof details !== "object") return undefined;
	const d = details as Record<string, unknown>;
	const durableCount = nonNegInt(d.durableCount);
	const observationCount = nonNegInt(d.observationCount);
	const knowledgeCount = nonNegInt(d.knowledgeCount);
	if (durableCount === undefined || observationCount === undefined || knowledgeCount === undefined)
		return undefined;
	if (durableCount + observationCount + knowledgeCount <= 0) return undefined;

	const rawTitles = Array.isArray(d.memoryTitles) ? d.memoryTitles : [];
	const memoryTitles: string[] = [];
	for (const item of rawTitles) {
		const title = cleanString(item, 160);
		if (title) memoryTitles.push(title);
		if (memoryTitles.length >= MAX_ITEMS) break;
	}

	const rawKnowledge = Array.isArray(d.knowledgeItems) ? d.knowledgeItems : [];
	const knowledgeItems: ContextRecallKnowledgeItem[] = [];
	for (const item of rawKnowledge) {
		if (!item || typeof item !== "object") continue;
		const rec = item as { path?: unknown; title?: unknown };
		const path = cleanString(rec.path, 240);
		if (!path) continue;
		const title = cleanString(rec.title, 160) ?? path;
		knowledgeItems.push({ path, title });
		if (knowledgeItems.length >= MAX_ITEMS) break;
	}

	return { durableCount, observationCount, knowledgeCount, memoryTitles, knowledgeItems };
}

/** A transcript row for a context-recall custom entry/message, keyed by timestamp. */
export function contextRecallDisplay(
	raw: unknown,
): { id: string; timestamp: number; recall: ContextRecall } | null {
	if (!raw || typeof raw !== "object") return null;
	const message = raw as {
		role?: unknown;
		customType?: unknown;
		details?: unknown;
		data?: unknown;
		timestamp?: unknown;
	};
	if (message.role !== "custom" || message.customType !== CONTEXT_RECALL_CUSTOM_TYPE) return null;
	const recall = decodeContextRecall(message.details ?? message.data);
	const timestamp =
		typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : 0;
	return recall ? { id: `context-recall-${timestamp}`, timestamp, recall } : null;
}
