import { existsSync } from "node:fs";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { DOMAIN_IDS } from "@gyoungwe/drone-contracts";
import { type CapabilityEntry, fingerprintOf } from "../router/entries.ts";
import { writeAtomic } from "../router/store.ts";
import { ENTRY_QUESTION, entryState, type JevAccess, mapPool } from "./jev.ts";

/** Jev answers keyed by the fingerprint of what was sent plus the model; low-confidence answers are kept too. */
export interface JevAnswer {
	domain: string;
	confidence: number;
}

interface CacheFile {
	v: 1;
	answers: Record<string, JevAnswer>;
}

/** Concurrency for entry classification (§4.3: at most four in flight). */
const JEV_CONCURRENCY = 4;

export function jevCacheFile(agentDir: string): string {
	return join(agentDir, "drone", "jev-domains.json");
}

function isAnswer(value: unknown): value is JevAnswer {
	if (typeof value !== "object" || value === null) return false;
	const answer = value as Record<string, unknown>;
	return typeof answer.domain === "string" && typeof answer.confidence === "number";
}

function isCache(value: unknown): value is CacheFile {
	if (typeof value !== "object" || value === null) return false;
	const file = value as Record<string, unknown>;
	const answers = file.answers;
	return (
		file.v === 1 && typeof answers === "object" && answers !== null && Object.values(answers).every(isAnswer)
	);
}

/** A corrupt cache is moved aside and rebuilt; it only ever costs repeated questions. */
async function readCache(file: string): Promise<CacheFile> {
	if (!existsSync(file)) return { v: 1, answers: {} };
	const text = await readFile(file, "utf8");
	try {
		const parsed: unknown = JSON.parse(text);
		if (isCache(parsed)) return parsed;
	} catch {
		// Falls through to quarantine below, like the capability index.
	}
	await rename(file, `${file}.corrupt-${Date.now()}`).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	return { v: 1, answers: {} };
}

function entryCacheKey(jev: JevAccess, entry: CapabilityEntry): string {
	const state = entryState(entry);
	return fingerprintOf([jev.model, state.kind ?? "", state.name ?? "", state.description ?? ""]);
}

export interface JevEntryDomainsResult {
	readonly answers: Map<string, JevAnswer>;
	/** 本轮存在待分类条目调用分类器失败或返回无效结果，调用方不得把分类器版本锁存为已完成。 */
	readonly degraded: boolean;
	/** 尚未命中缓存的条目（cacheOnly 模式下由后台异步补全）。 */
	readonly missing?: readonly CapabilityEntry[];
}

export interface JevEntryDomainsOptions {
	/** 仅读取本地缓存，不阻塞等待远程/本地 ONNX 分类；未命中条目通过 `missing` 返回供后台补全。 */
	readonly cacheOnly?: boolean;
}

/**
 * D2: asks Jev for entries without a declared or manual domain, reusing cached answers. Returns every answer
 * by entry key plus whether any missing entry failed classification.
 */
export async function jevEntryDomainsWithStatus(
	jev: JevAccess,
	entries: readonly CapabilityEntry[],
	agentDir: string,
	options?: JevEntryDomainsOptions,
): Promise<JevEntryDomainsResult> {
	const file = jevCacheFile(agentDir);
	const cache = await readCache(file);
	const found = new Map<string, JevAnswer>();
	const missing: { entry: CapabilityEntry; cacheKey: string }[] = [];
	for (const entry of entries) {
		const cacheKey = entryCacheKey(jev, entry);
		const cached = cache.answers[cacheKey];
		if (cached) found.set(entry.key, cached);
		else missing.push({ entry, cacheKey });
	}
	if (options?.cacheOnly) {
		return {
			answers: found,
			degraded: missing.length > 0,
			missing: missing.map((item) => item.entry),
		};
	}
	const asked = await mapPool(missing, JEV_CONCURRENCY, async ({ entry, cacheKey }) => {
		const answer = await jev.classify(entryState(entry), ENTRY_QUESTION);
		return answer && DOMAIN_IDS.has(answer.choice)
			? { entry, cacheKey, answer: { domain: answer.choice, confidence: answer.confidence } }
			: undefined;
	});
	const fresh = asked.filter((item) => item !== undefined);
	for (const { entry, cacheKey, answer } of fresh) {
		found.set(entry.key, answer);
		cache.answers[cacheKey] = answer;
	}
	if (fresh.length) {
		const latest = await readCache(file);
		const merged: CacheFile = { v: 1, answers: { ...latest.answers, ...cache.answers } };
		await writeAtomic(file, `${JSON.stringify(merged, null, "\t")}\n`);
	}
	return { answers: found, degraded: missing.length > 0 && fresh.length < missing.length };
}

export async function jevEntryDomains(
	jev: JevAccess,
	entries: readonly CapabilityEntry[],
	agentDir: string,
): Promise<Map<string, JevAnswer>> {
	return (await jevEntryDomainsWithStatus(jev, entries, agentDir)).answers;
}
