import {
	RESOURCE_BRIEF_BATCH,
	type ResourceBriefGeneration,
	type ResourceBriefInput,
	type ResourceBriefResult,
	type ResourceBriefView,
	resourceBriefKey,
} from "@drone/shared";
import type { SummaryCompletion } from "../session-engine/summary-model";
import { acceptBrief, BRIEF_SYSTEM_PROMPT, briefFingerprint, briefPrompt } from "./brief-text";
import type { BriefEntry, ResourceBriefStore } from "./store";

export interface ResourceBriefServicePort {
	/** 已有简介（不调用模型），按输入计算是否过期。 */
	get(items: readonly ResourceBriefInput[]): Promise<Record<string, ResourceBriefView>>;
	/** 缺简介或过期的逐条生成；没有轻量摘要模型 → unavailable。 */
	generate(items: readonly ResourceBriefInput[]): Promise<ResourceBriefGeneration>;
	/** 用户改写；空串 = 清掉（之后交回模型）。 */
	set(key: string, zh: string): Promise<ResourceBriefView | null>;
}

export interface ResourceBriefDeps {
	store: ResourceBriefStore;
	complete: SummaryCompletion;
	now?: () => number;
}

type Outcome = ResourceBriefResult | "unavailable";

/** 简介生成只用很少的输出；推理型模型也留出余量。 */
const MAX_TOKENS = 200;

function view(entry: BriefEntry, fingerprint: string): ResourceBriefView {
	const fresh = entry.source === "user" || entry.fingerprint === fingerprint;
	return { zh: entry.zh, source: entry.source, fresh, updatedAt: entry.updatedAt };
}

const isFresh = (entry: BriefEntry | undefined, fingerprint: string) =>
	!!entry && view(entry, fingerprint).fresh;

export function createResourceBriefService(deps: ResourceBriefDeps): ResourceBriefServicePort {
	const now = deps.now ?? Date.now;
	/** 同一条正在生成时（页面后台补齐与安装后补齐撞上）共用一次模型调用。 */
	const inFlight = new Map<string, Promise<Outcome>>();

	async function produce(item: ResourceBriefInput, key: string, fingerprint: string): Promise<Outcome> {
		const raw = await deps.complete(BRIEF_SYSTEM_PROMPT, briefPrompt(item), MAX_TOKENS);
		if (raw === null) return "unavailable";
		const zh = acceptBrief(raw);
		if (!zh) return { key, error: "brief-rejected" };
		const entry: BriefEntry = { zh, source: "model", fingerprint, updatedAt: now() };
		// 生成期间用户自己写了简介的，保留用户的。
		const stored = await deps.store.change(key, (current) => (current?.source === "user" ? current : entry));
		return stored ? { key, brief: view(stored, fingerprint) } : { key, error: "brief-not-saved" };
	}

	async function generateOne(item: ResourceBriefInput): Promise<Outcome> {
		const key = resourceBriefKey(item);
		const fingerprint = briefFingerprint(item);
		const existing = deps.store.read()[key];
		if (existing && isFresh(existing, fingerprint)) return { key, brief: view(existing, fingerprint) };
		const pending = inFlight.get(key);
		if (pending) return pending;
		const run = produce(item, key, fingerprint)
			.catch((error: unknown): Outcome => ({ key, error: String((error as Error)?.message ?? error) }))
			.finally(() => inFlight.delete(key));
		inFlight.set(key, run);
		return run;
	}

	return {
		async get(items) {
			const briefs = deps.store.read();
			const found: Record<string, ResourceBriefView> = {};
			for (const item of items) {
				const key = resourceBriefKey(item);
				const entry = briefs[key];
				if (entry) found[key] = view(entry, briefFingerprint(item));
			}
			return found;
		},
		async generate(items) {
			const results: ResourceBriefResult[] = [];
			for (const item of items.slice(0, RESOURCE_BRIEF_BATCH)) {
				const outcome = await generateOne(item);
				if (outcome === "unavailable") return { status: "unavailable" };
				results.push(outcome);
			}
			return { status: "ok", results };
		},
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
