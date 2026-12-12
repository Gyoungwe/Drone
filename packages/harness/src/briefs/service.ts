import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { mapPool } from "../models/map-pool.ts";
import type { ModelRef } from "../models/settings.ts";
import {
	acceptBrief,
	BRIEF_SYSTEM_PROMPT,
	type BriefInput,
	briefFingerprint,
	briefKey,
	briefPrompt,
} from "./brief-text.ts";
import type { BriefEntry, BriefStore } from "./store.ts";

/** One completion on the summary model; null when no summary model is set (nothing is generated). */
export type SummaryCompletion = (
	systemPrompt: string,
	text: string,
	maxTokens: number,
) => Promise<string | null>;

export interface BriefView {
	zh: string;
	source: "model" | "user";
	fresh: boolean;
	updatedAt: number;
}
type BriefResult = { key: string; brief?: BriefView; error?: string };
export type BriefGeneration = { status: "unavailable" } | { status: "ok"; results: BriefResult[] };

/** Items per `generate` call, as in the host's UI contract; `fill` has no cap. */
export const BRIEF_BATCH = 6;
const MAX_TOKENS = 200;
const FILL_CONCURRENCY = 4;

function view(entry: BriefEntry, fingerprint: string): BriefView {
	const fresh = entry.source === "user" || entry.fingerprint === fingerprint;
	return { zh: entry.zh, source: entry.source, fresh, updatedAt: entry.updatedAt };
}

type Outcome = BriefResult | "unavailable";

export interface BriefService {
	/** Stored briefs (no model call), each marked fresh or stale against the item. */
	get(items: readonly BriefInput[]): Record<string, BriefView>;
	/** Missing or stale briefs, at most BRIEF_BATCH; no summary model → unavailable. */
	generate(items: readonly BriefInput[]): Promise<BriefGeneration>;
	/** Every missing or stale brief, four at a time; the index uses this. */
	fill(items: readonly BriefInput[]): Promise<BriefGeneration>;
	/** User edit; an empty string clears it (back to the model). */
	set(key: string, zh: string): Promise<BriefView | null>;
}

interface BriefDependencies {
	store: BriefStore;
	complete: SummaryCompletion;
	now?: () => number;
}

export function createBriefService(deps: BriefDependencies): BriefService {
	const now = deps.now ?? Date.now;
	/** Two callers asking for the same item share one model call. */
	const inFlight = new Map<string, Promise<Outcome>>();
	async function produce(item: BriefInput, key: string, fingerprint: string): Promise<Outcome> {
		const raw = await deps.complete(BRIEF_SYSTEM_PROMPT, briefPrompt(item), MAX_TOKENS);
		if (raw === null) return "unavailable";
		const zh = acceptBrief(raw);
		if (!zh) return { key, error: "brief-rejected" };
		const entry: BriefEntry = { zh, source: "model", fingerprint, updatedAt: now() };
		// A brief the user wrote while the model was answering wins.
		const stored = await deps.store.change(key, (current) => (current?.source === "user" ? current : entry));
		return stored ? { key, brief: view(stored, fingerprint) } : { key, error: "brief-not-saved" };
	}
	function generateOne(item: BriefInput): Promise<Outcome> {
		const key = briefKey(item);
		const fingerprint = briefFingerprint(item);
		const existing = deps.store.read()[key];
		if (existing && view(existing, fingerprint).fresh)
			return Promise.resolve({ key, brief: view(existing, fingerprint) });
		const pending = inFlight.get(key);
		if (pending) return pending;
		const run = produce(item, key, fingerprint)
			.catch(
				(error: unknown): Outcome => ({ key, error: error instanceof Error ? error.message : String(error) }),
			)
			.finally(() => inFlight.delete(key));
		inFlight.set(key, run);
		return run;
	}

	async function generateAll(items: readonly BriefInput[], concurrency: number): Promise<BriefGeneration> {
		const outcomes = await mapPool(items, concurrency, generateOne);
		const results = outcomes.filter((outcome): outcome is BriefResult => outcome !== "unavailable");
		return results.length < outcomes.length ? { status: "unavailable" } : { status: "ok", results };
	}

	return {
		get(items) {
			const briefs = deps.store.read();
			const found: Record<string, BriefView> = {};
			for (const item of items) {
				const entry = briefs[briefKey(item)];
				if (entry) found[briefKey(item)] = view(entry, briefFingerprint(item));
			}
			return found;
		},
		generate: (items) => generateAll(items.slice(0, BRIEF_BATCH), 3),
		fill: (items) => generateAll(items, FILL_CONCURRENCY),
		async set(key, zh) {
			const text = zh.trim();
			const entry: BriefEntry | undefined = text
				? { zh: text, source: "user", fingerprint: "", updatedAt: now() }
				: undefined;
			const stored = await deps.store.change(key, () => entry);
			return stored ? view(stored, "") : null;
		},
	};
}

/** Settings › summary model through Pi's registry. A set but unknown model is an error, not a silent switch. */
export function summaryCompleter(registry: ModelRegistry, ref: ModelRef | undefined): SummaryCompletion {
	return async (systemPrompt, text, maxTokens) => {
		if (!ref) return null;
		const model = registry.find(ref.provider, ref.model);
		if (!model) throw new Error(`Summary model ${ref.provider}/${ref.model} is not available`);
		const response = await registry.complete(
			model,
			{ systemPrompt, messages: [{ role: "user", content: text, timestamp: Date.now() }] },
			{ maxTokens, maxRetries: 0 },
		);
		if (response.stopReason === "error" || response.stopReason === "aborted")
			throw new Error(String(response.errorMessage || `summary model ${response.stopReason}`).slice(0, 300));
		return response.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n")
			.trim();
	};
}
