import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { DOMAINS } from "../router/domains.ts";
import { scrub } from "./scrub.ts";
import type { ModelSettings } from "./settings.ts";

/** One choice question over already-scrubbed state; undefined when the service fails, times out or is offline. */
export type Classifier = (
	state: Readonly<Record<string, string>>,
	question: { instructions: string; criteria: Record<string, string> },
) => Promise<{ choice: string; confidence: number } | undefined>;

export interface JevAccess {
	classify: Classifier;
	/** `provider/model`; part of every cache key, so switching models re-asks. */
	model: string;
}

const JEV_TIMEOUT_MS = 8_000;
const NAME_LIMIT = 200;
const DESCRIPTION_LIMIT = 1_000;
/** D4: the user's sentence is cut to this before it leaves. */
export const TURN_TEXT_LIMIT = 2_000;
/** Short follow-up utterances below this length include a bounded previous user intent excerpt. */
export const SHORT_TURN_CONTEXT_THRESHOLD = 80;
/** Hard cap for the previous user intent excerpt appended to short follow-ups (no files/memory). */
export const PREVIOUS_USER_INTENT_LIMIT = 180;
const NO_DOMAIN = "none";

/**
 * Jev through Pi's model registry. Off (undefined) unless the user supplied a key: the host's answer, or Pi's
 * own credentials for the provider in plain Pi. The key goes per request; nothing is cached here.
 */
export async function createJev(
	registry: ModelRegistry,
	settings: ModelSettings,
): Promise<JevAccess | undefined> {
	const ref = settings.jev;
	if (!ref) return undefined;
	const model = registry.findOfType("classifier", ref.provider, ref.model);
	if (!model) return undefined;
	const apiKey = ref.apiKey ?? (await registry.getApiKeyForProvider(ref.provider));
	if (!apiKey) return undefined;
	const classify: Classifier = async (state, question) => {
		const result = await registry.classify(
			model,
			{ state: { ...state }, questions: { domain: { type: "choice", ...question } } },
			{ apiKey, signal: AbortSignal.timeout(JEV_TIMEOUT_MS) },
		);
		const answer = result.stopReason === "stop" ? result.answers.domain : undefined;
		return answer?.type === "choice" ? { choice: answer.choice, confidence: answer.confidence } : undefined;
	};
	return { classify, model: `${ref.provider}/${ref.resolvedModel ?? ref.model}` };
}

function domainCriteria(): Record<string, string> {
	return Object.fromEntries(DOMAINS.map((domain) => [domain.id, domain.name]));
}

/** Whitelist for entry classification: kind, name and description, scrubbed. Bodies never leave. */
export function entryState(entry: {
	kind: string;
	name: string;
	description: string;
}): Record<string, string> {
	return {
		kind: entry.kind,
		name: scrub(entry.name, NAME_LIMIT),
		description: scrub(entry.description, DESCRIPTION_LIMIT),
	};
}

export const ENTRY_QUESTION = {
	instructions:
		"Which research capability domain does this assistant capability (a skill, tool, MCP server or connector) belong to?",
	criteria: domainCriteria(),
};

const TURN_QUESTION = {
	instructions: "Which research capability domain does the user's `message` need, if any?",
	criteria: { ...domainCriteria(), [NO_DOMAIN]: "Not about any of these domains" },
};

/**
 * Builds the scrubbed outbound `message` for Jev turn routing.
 * Strict data-egress boundary: never includes file contents, sample data, assistant output, or memory.
 * Only when the current user utterance is short (< 80 chars) and a previous user utterance exists,
 * appends a scrubbed excerpt of the previous user intent truncated to <= 180 chars.
 */
export function buildTurnRoutingMessage(text: string, previousUserText?: string): string {
	const current = scrub(text, TURN_TEXT_LIMIT);
	if (!current) return "";
	if (current.length >= SHORT_TURN_CONTEXT_THRESHOLD || !previousUserText) return current;
	const previous = scrub(previousUserText, PREVIOUS_USER_INTENT_LIMIT);
	if (!previous || previous === current) return current;
	return `${current}\n上一轮用户意图摘录：${previous}`;
}

export interface TurnClassificationDetail {
	readonly domain: string | null;
	readonly confidence: number;
	readonly belowThreshold: boolean;
	readonly model: string;
}

/** D4 fallback with raw confidence details for corpus capture (preserves gray-zone below-threshold samples). */
export async function classifyTurnDetailed(
	jev: JevAccess,
	text: string,
	threshold: number,
	previousUserText?: string,
): Promise<TurnClassificationDetail | undefined> {
	const message = buildTurnRoutingMessage(text, previousUserText);
	if (!message) return undefined;
	const answer = await jev.classify({ message }, TURN_QUESTION);
	if (!answer) return undefined;
	const belowThreshold = answer.confidence < threshold;
	if (answer.choice === NO_DOMAIN) {
		return { domain: null, confidence: answer.confidence, belowThreshold, model: jev.model };
	}
	return DOMAINS.some((domain) => domain.id === answer.choice)
		? { domain: answer.choice, confidence: answer.confidence, belowThreshold, model: jev.model }
		: undefined;
}

/** D4 fallback: only the user's own sentence (plus a <=180-char prior user intent excerpt for short follow-ups) is sent. */
export async function classifyTurn(
	jev: JevAccess,
	text: string,
	threshold: number,
	previousUserText?: string,
): Promise<{ domain: string | null; confidence: number } | undefined> {
	const detail = await classifyTurnDetailed(jev, text, threshold, previousUserText);
	if (!detail || detail.belowThreshold) return undefined;
	return { domain: detail.domain, confidence: detail.confidence };
}

/** Runs `work` over `items` with at most `limit` in flight. */
export async function mapPool<T, R>(
	items: readonly T[],
	limit: number,
	work: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = new Array(items.length);
	const next = { index: 0 };
	const lane = async () => {
		while (next.index < items.length) {
			const index = next.index++;
			results[index] = await work(items[index] as T);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
	return results;
}
