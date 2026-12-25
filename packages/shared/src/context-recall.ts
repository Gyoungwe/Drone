import { cleanRecallTitles, isNoisyRecallText } from "@gyoungwe/drone-contracts/recall-filter";

/**
 * First-turn automatic context recall entry (`drone-context-recall`, emitted by backend memory harness
 * via `pi.appendEntry`): carries durable/observation memory counts, recalled memory titles, and related
 * knowledge-base note references so the UI renders them at the top of `ProcessBlock`.
 */
export const CONTEXT_RECALL_CUSTOM_TYPE = "drone-context-recall";

export type ContextRecallEngine = "laya-local" | "hosted-jev";

export interface ContextRecallKnowledgeItem {
	path: string;
	title: string;
}

export interface ContextRecallGate {
	needVault: boolean;
	needSessionRecall: boolean;
	needTemporal: boolean;
	confidences?: {
		needVault?: number;
		needSessionRecall?: number;
		needTemporal?: number;
	};
	fallbackReason?: string;
}

export interface ContextRecallRerank {
	totalCandidates: number;
	keptCount: number;
	topScore?: number;
	titles?: string[];
	fallbackReason?: string;
	degradedToLexical?: boolean;
	embeddingUnavailableReason?: string;
}

export interface ContextRecall {
	durableCount: number;
	observationCount: number;
	knowledgeCount: number;
	memoryTitles: string[];
	knowledgeItems: ContextRecallKnowledgeItem[];
	engine?: ContextRecallEngine;
	recallGate?: ContextRecallGate;
	recallRerank?: ContextRecallRerank;
	degradedToLexical?: boolean;
	embeddingUnavailableReason?: string;
}

const MAX_ITEMS = 32;

const nonNegInt = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

const unitNum = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;

function stripControlAndAnsi(value: string, singleLine: boolean): string {
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code === 0x1b && value.charCodeAt(i + 1) === 0x5b) {
			let j = i + 2;
			while (
				j < value.length &&
				((value.charCodeAt(j) >= 0x30 && value.charCodeAt(j) <= 0x3f) ||
					(value.charCodeAt(j) >= 0x20 && value.charCodeAt(j) <= 0x2f))
			) {
				j += 1;
			}
			if (j < value.length && value.charCodeAt(j) >= 0x40 && value.charCodeAt(j) <= 0x7e) {
				i = j;
				continue;
			}
			continue;
		}
		if (code === 0x7f || (code >= 0x80 && code <= 0x9f)) continue;
		if (code < 0x20) {
			if (!singleLine && (code === 0x09 || code === 0x0a)) out += value[i];
			else if (singleLine && (code === 0x09 || code === 0x0a || code === 0x0d)) out += " ";
			continue;
		}
		out += value[i];
	}
	return out;
}

const cleanString = (value: unknown, max: number): string | undefined => {
	if (typeof value !== "string") return undefined;
	const trimmed = stripControlAndAnsi(value, false).trim();
	if (!trimmed) return undefined;
	return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
};

const cleanSingleLine = (value: unknown, max: number): string | undefined => {
	if (typeof value !== "string") return undefined;
	const collapsed = stripControlAndAnsi(value, true).replaceAll(/\s+/g, " ").trim();
	if (!collapsed) return undefined;
	return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
};

function decodeRecallGate(raw: unknown): ContextRecallGate | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	if (
		typeof r.needVault !== "boolean" ||
		typeof r.needSessionRecall !== "boolean" ||
		typeof r.needTemporal !== "boolean"
	) {
		return undefined;
	}
	const rawConf =
		r.confidences && typeof r.confidences === "object"
			? (r.confidences as Record<string, unknown>)
			: undefined;
	const confidences = rawConf
		? {
				...(unitNum(rawConf.needVault) !== undefined ? { needVault: unitNum(rawConf.needVault) } : {}),
				...(unitNum(rawConf.needSessionRecall) !== undefined
					? { needSessionRecall: unitNum(rawConf.needSessionRecall) }
					: {}),
				...(unitNum(rawConf.needTemporal) !== undefined
					? { needTemporal: unitNum(rawConf.needTemporal) }
					: {}),
			}
		: undefined;
	const fallbackReason = cleanString(r.fallbackReason, 120);
	return {
		needVault: r.needVault,
		needSessionRecall: r.needSessionRecall,
		needTemporal: r.needTemporal,
		...(confidences && Object.keys(confidences).length > 0 ? { confidences } : {}),
		...(fallbackReason ? { fallbackReason } : {}),
	};
}

function decodeRecallRerank(raw: unknown): ContextRecallRerank | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	const totalCandidates = nonNegInt(r.totalCandidates);
	const keptCount = nonNegInt(r.keptCount);
	if (totalCandidates === undefined || keptCount === undefined) return undefined;
	const topScore = unitNum(r.topScore);
	const titles = Array.isArray(r.titles)
		? r.titles
				.map((t) => cleanString(t, 160))
				.filter((t): t is string => Boolean(t))
				.slice(0, MAX_ITEMS)
		: undefined;
	const fallbackReason = cleanString(r.fallbackReason, 120);
	const degradedToLexical = typeof r.degradedToLexical === "boolean" ? r.degradedToLexical : undefined;
	const embeddingUnavailableReason = cleanSingleLine(r.embeddingUnavailableReason, 160);
	return {
		totalCandidates,
		keptCount,
		...(topScore !== undefined ? { topScore } : {}),
		...(titles && titles.length > 0 ? { titles } : {}),
		...(fallbackReason ? { fallbackReason } : {}),
		...(degradedToLexical !== undefined ? { degradedToLexical } : {}),
		...(embeddingUnavailableReason ? { embeddingUnavailableReason } : {}),
	};
}

function decodeKnowledgeItems(raw: unknown): ContextRecallKnowledgeItem[] {
	const list = Array.isArray(raw) ? raw : [];
	const items: ContextRecallKnowledgeItem[] = [];
	const seen = new Set<string>();
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const rec = item as { path?: unknown; title?: unknown };
		const path = cleanString(rec.path, 240);
		if (!path || seen.has(path)) continue;
		seen.add(path);
		items.push({ path, title: cleanString(rec.title, 160) ?? path });
		if (items.length >= MAX_ITEMS) break;
	}
	return items;
}

/** Decodes a `drone-context-recall` payload; returns undefined if malformed or empty. */
export function decodeContextRecall(details: unknown): ContextRecall | undefined {
	if (!details || typeof details !== "object") return undefined;
	const d = details as Record<string, unknown>;
	const rawDurable = d.durableCount !== undefined ? nonNegInt(d.durableCount) : undefined;
	const rawObs = d.observationCount !== undefined ? nonNegInt(d.observationCount) : undefined;
	const rawKnow = d.knowledgeCount !== undefined ? nonNegInt(d.knowledgeCount) : undefined;
	if (
		(d.durableCount !== undefined && rawDurable === undefined) ||
		(d.observationCount !== undefined && rawObs === undefined) ||
		(d.knowledgeCount !== undefined && rawKnow === undefined)
	)
		return undefined;
	const engine: ContextRecallEngine | undefined =
		d.engine === "laya-local" || d.engine === "hosted-jev" ? d.engine : undefined;
	const recallGate = decodeRecallGate(d.recallGate);
	const recallRerank = decodeRecallRerank(d.recallRerank);
	const hasV2 = Boolean(recallGate || recallRerank);
	if (!hasV2 && (rawDurable === undefined || rawObs === undefined || rawKnow === undefined)) return undefined;

	const rawTitles = Array.isArray(d.memoryTitles) ? d.memoryTitles : [];
	const memoryTitles = cleanRecallTitles(
		rawTitles
			.filter((item): item is string => typeof item === "string" && !isNoisyRecallText(item))
			.map((item) => cleanString(item, 160))
			.filter((t): t is string => Boolean(t)),
		MAX_ITEMS,
	);
	const rawKnowledge = Array.isArray(d.knowledgeItems) ? d.knowledgeItems : [];
	const knowledgeItems = decodeKnowledgeItems(rawKnowledge);
	const durableCount = rawDurable ?? (rawObs === undefined ? memoryTitles.length : 0);
	const observationCount = rawObs ?? 0;
	const knowledgeCount = rawKnow ?? knowledgeItems.length;
	const effectiveDurable = rawTitles.length > 0 && memoryTitles.length === 0 ? 0 : durableCount;
	const effectiveObservation = rawTitles.length > 0 && memoryTitles.length === 0 ? 0 : observationCount;
	const effectiveKnowledge = rawKnowledge.length > 0 && knowledgeItems.length === 0 ? 0 : knowledgeCount;
	if (effectiveDurable + effectiveObservation + effectiveKnowledge <= 0 && !hasV2) return undefined;

	const degradedToLexical = typeof d.degradedToLexical === "boolean" ? d.degradedToLexical : undefined;
	const embeddingUnavailableReason = cleanSingleLine(d.embeddingUnavailableReason, 160);
	return {
		durableCount: effectiveDurable,
		observationCount: effectiveObservation,
		knowledgeCount: effectiveKnowledge,
		memoryTitles,
		knowledgeItems,
		...(engine ? { engine } : {}),
		...(recallGate ? { recallGate } : {}),
		...(recallRerank ? { recallRerank } : {}),
		...(degradedToLexical !== undefined ? { degradedToLexical } : {}),
		...(embeddingUnavailableReason ? { embeddingUnavailableReason } : {}),
	};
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
