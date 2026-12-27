import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sanitizeMemoryText } from "@gyoungwe/drone-contracts";
import { bm25Scores, lexicalCoverage } from "./lexical.ts";
import { raceWithBudget } from "./recall-errors.ts";
import {
	doubleScrubRecall,
	isForeignProjectCandidate,
	normalizeProjectPath,
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	VAULT_CANDIDATES_CHANNEL,
} from "./recall-types.ts";
import {
	DEFAULT_RECALL_RRF_K,
	RECALL_VECTOR_EMBED_DIM,
	type RecallVectorEmbedder,
	resolveRecallVectorEmbedder,
} from "./recall-vector.ts";
import { cosineSimilarity } from "./skill-prefilter.ts";

export const MEMORY_CAP_PER_SOURCE = 2;
export const MEMORY_VECTOR_LOOKUP_CHANNEL = "drone:harness/memory-vector-lookup/v1";
const RESERVED_RE = /^(?:core-profile\.md|memory\.md|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))/iu;
const UNSAFE_NAME_RE =
	/[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/u;
const isSafeRecallFile = (n: string) =>
	!n.startsWith(".") &&
	!n.includes("..") &&
	n.toLowerCase().endsWith(".md") &&
	!RESERVED_RE.test(n) &&
	!UNSAFE_NAME_RE.test(n);
const tryOr = <T>(fn: () => T): T | undefined => {
	try {
		return fn();
	} catch {
		return undefined;
	}
};
const emptyResult = (reason?: string): MemoryRecallResult => ({
	candidates: [],
	degradedToLexical: Boolean(reason),
	...(reason ? { embeddingUnavailableReason: reason } : {}),
	vectorScoredCount: 0,
});
const SUMMARY_MAX_CHARS = 220;
const TEMPORAL_HALF_LIFE_DAYS = 30;

export interface ScannedMemoryEntry {
	readonly id: string;
	readonly layer: "global" | "project";
	readonly file: string;
	readonly title: string;
	readonly summary: string;
	readonly rawText: string;
	readonly savedAt?: string;
	readonly sentAt?: string;
	readonly projectPath?: string;
}
export type MemoryVectorLookupFn = (
	entries: readonly ScannedMemoryEntry[],
) => ReadonlyMap<string, Float32Array> | Promise<ReadonlyMap<string, Float32Array>>;
export interface MemoryVectorLookupRequest {
	readonly v: 1;
	vectorLookup?: MemoryVectorLookupFn;
}
export interface MemoryRecallProviderOptions {
	readonly globalMemoryDir?: string;
	readonly projectCwd?: string;
	readonly projectTrusted?: boolean;
	readonly needTemporal?: boolean;
	readonly frozenCoreProfileIds?: Iterable<string>;
	readonly frozenCoreProfileTexts?: Iterable<string>;
	readonly vectorLookup?: MemoryVectorLookupFn;
	readonly embedder?: RecallVectorEmbedder;
	readonly capPerSource?: number;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
}
export interface MemoryRecallResult {
	readonly candidates: RecallCandidateItem[];
	readonly degradedToLexical: boolean;
	readonly embeddingUnavailableReason?: string;
	readonly vectorScoredCount: number;
}
export { isForeignProjectCandidate, normalizeProjectPath };

const normDedup = (s: string) =>
	s
		.toLowerCase()
		.replaceAll(/[\s\p{P}]+/gu, " ")
		.trim();
function parseMarkdown(raw: string): { meta: Record<string, string>; body: string } {
	const meta: Record<string, string> = {};
	const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
	if (!m) return { meta, body: raw.trim() };
	for (const line of (m[1] ?? "").split(/\r?\n/)) {
		const idx = line.indexOf(":");
		if (idx <= 0) continue;
		const key = line.slice(0, idx).trim();
		const val = line
			.slice(idx + 1)
			.trim()
			.replaceAll(/^["']|["']$/g, "");
		if (key && val) meta[key] = val;
	}
	return { meta, body: (m[2] ?? "").trim() };
}

function scanMemoryDir(dirPath: string, layer: "global" | "project", normCwd?: string): ScannedMemoryEntry[] {
	const dirSt = lstatSync(dirPath, { throwIfNoEntry: false });
	if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return [];
	const realDirRaw = tryOr(() => realpathSync.native(dirPath));
	const realDir = realDirRaw ? normalizeProjectPath(realDirRaw) : "";
	const names =
		realDir && (layer !== "project" || !normCwd || realDir === `${normCwd}/.pi/pi-core/memory`)
			? tryOr(() => readdirSync(dirPath))
			: undefined;
	if (!names) return [];
	const out: ScannedMemoryEntry[] = [];
	for (const name of names) {
		const normName = name.normalize("NFC");
		if (!isSafeRecallFile(normName)) continue;
		const full = join(dirPath, name);
		const st = lstatSync(full, { throwIfNoEntry: false });
		const realFull = st && !st.isSymbolicLink() && st.isFile() ? tryOr(() => realpathSync.native(full)) : "";
		if (!realFull || !normalizeProjectPath(realFull)?.startsWith(`${realDir}/`)) continue;
		const raw = tryOr(() => readFileSync(full, "utf8"));
		if (raw === undefined) continue;
		const { meta, body } = parseMarkdown(raw);
		const title = sanitizeMemoryText(meta.name || basename(normName, ".md"));
		const text = sanitizeMemoryText([meta.description, body].filter(Boolean).join(" — ")) || title;
		if (!text) continue;
		out.push({
			id: meta.id || `memory:${layer}:${normName}`,
			layer,
			file: normName,
			title,
			summary: doubleScrubRecall(text, SUMMARY_MAX_CHARS),
			rawText: text,
			...(meta.savedAt ? { savedAt: meta.savedAt } : {}),
			...(meta.sentAt ? { sentAt: meta.sentAt } : {}),
			...(layer === "project" && normCwd ? { projectPath: normCwd } : {}),
		});
	}
	return out;
}

function isFrozenDuplicate(entry: ScannedMemoryEntry, ids: ReadonlySet<string>, texts: readonly string[]) {
	if (ids.has(entry.id) || ids.has(entry.file)) return true;
	if (texts.length === 0) return false;
	const [body, summary, title] = [normDedup(entry.rawText), normDedup(entry.summary), normDedup(entry.title)];
	return texts.some(
		(f) =>
			f === body ||
			f === summary ||
			f === title ||
			(f.length >= 8 && (body.includes(f) || (body.length >= 8 && f.includes(body)))),
	);
}
const recencyScore = (entry: ScannedMemoryEntry, nowMs: number): number => {
	const ts = Date.parse(entry.sentAt || entry.savedAt || "");
	const days = Number.isFinite(ts) ? Math.max(0, (nowMs - ts) / 86_400_000) : -1;
	return days >= 0 ? Math.exp(-Math.LN2 * (days / TEMPORAL_HALF_LIFE_DAYS)) : 0;
};
function toFiniteVec(raw: readonly number[] | Float32Array | undefined, dim: number) {
	if (!raw || raw.length !== dim) return undefined;
	const out = raw instanceof Float32Array ? raw : new Float32Array(raw);
	let sq = 0;
	for (let i = 0; i < dim; i += 1) {
		const v = out[i] ?? Number.NaN;
		if (!Number.isFinite(v)) return undefined;
		sq += v * v;
	}
	return sq > 0 ? out : undefined;
}
async function computeVectorScores(
	query: string,
	entries: readonly ScannedMemoryEntry[],
	options: MemoryRecallProviderOptions,
): Promise<{ scores?: Map<number, number>; degraded: boolean; reason?: string }> {
	if (options.signal?.aborted) return { degraded: true, reason: "aborted" };
	if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0))
		return { degraded: true, reason: "timeout" };
	const embedder = options.embedder;
	if (!embedder) return { degraded: true, reason: "embedder-unavailable" };
	const dim = embedder.dimension ?? RECALL_VECTOR_EMBED_DIM;
	const cached = options.vectorLookup
		? await Promise.resolve(options.vectorLookup(entries)).catch(() => new Map<string, Float32Array>())
		: new Map<string, Float32Array>();
	const [missingIdx, missingTexts, vecs] = [[] as number[], [] as string[], new Map<number, Float32Array>()];
	for (let i = 0; i < entries.length; i += 1) {
		const e = entries[i];
		if (!e) continue;
		const hit = toFiniteVec(
			cached.get(e.id) ?? cached.get(`${e.layer}:${e.file}`) ?? cached.get(e.file),
			dim,
		);
		if (hit) vecs.set(i, hit);
		else {
			missingIdx.push(i);
			missingTexts.push([e.title, e.summary].filter(Boolean).join(" "));
		}
	}
	const runEmbed = <T>(p: Promise<T>) =>
		options.timeoutMs === undefined && !options.signal
			? p
			: raceWithBudget(p, options.timeoutMs ?? 30_000, options.signal).then((r) => {
					if (r !== undefined) return r;
					throw new Error(options.signal?.aborted ? "aborted" : "timeout");
				});
	try {
		const opts = { signal: options.signal, timeoutMs: options.timeoutMs };
		const qRes = await runEmbed(embedder.embedTexts([query], { role: "query", ...opts }));
		const qVec = toFiniteVec(qRes?.vectors?.[0], dim);
		if (!qVec) return { degraded: true, reason: "invalid-query-vector" };
		if (missingTexts.length > 0) {
			const pRes = await runEmbed(embedder.embedTexts(missingTexts, { role: "passage", ...opts }));
			missingIdx.forEach((idx, j) => {
				const vec = toFiniteVec(pRes?.vectors?.[j], dim);
				if (vec) vecs.set(idx, vec);
			});
		}
		const scores = new Map<number, number>();
		for (const [idx, vec] of vecs) {
			const cos = cosineSimilarity(qVec, vec);
			if (Number.isFinite(cos)) scores.set(idx, cos);
		}
		return scores.size > 0
			? { scores, degraded: false }
			: { degraded: true, reason: "invalid-candidate-vectors" };
	} catch (err) {
		const timedOut = err instanceof Error && /timeout|timed out/i.test(err.message);
		return {
			degraded: true,
			reason: options.signal?.aborted ? "aborted" : timedOut ? "timeout" : "embedder-error",
		};
	}
}
function toCandidate(
	entry: ScannedMemoryEntry,
	lexicalScore: number,
	vectorScore?: number,
): RecallCandidateItem {
	const proj = entry.layer === "project";
	return {
		id: entry.id,
		title: entry.title,
		path: `memory:${entry.layer}/${entry.file}`,
		summary: entry.summary,
		source: "memory",
		scope: proj ? "project" : "shared",
		matchedScope: proj ? "project" : "shared",
		...(proj ? { projectScoped: true, projectPath: entry.projectPath } : {}),
		lexicalScore,
		...(vectorScore !== undefined ? { vectorScore } : {}),
		...(entry.savedAt ? { savedAt: entry.savedAt } : {}),
		...(entry.sentAt ? { sentAt: entry.sentAt } : {}),
	};
}
function addRrfArm(
	rrf: Map<number, number>,
	scored: readonly { i: number; s: number; c?: number }[],
	w: number,
) {
	const sorted = scored
		.filter((r) => r.s > 0 || (r.c ?? 0) > 0)
		.sort((a, b) => b.s - a.s || (b.c ?? 0) - (a.c ?? 0) || a.i - b.i);
	for (const [r, row] of sorted.entries())
		rrf.set(row.i, (rrf.get(row.i) ?? 0) + w / (DEFAULT_RECALL_RRF_K + r + 1));
}
/** Scans Layer 1 Markdown entries, deduplicates Core Profile, enforces isolation, scores & caps at 2. */
export async function collectMemoryRecallCandidates(
	query: string,
	options: MemoryRecallProviderOptions = {},
): Promise<MemoryRecallResult> {
	const cap = Math.max(0, options.capPerSource ?? MEMORY_CAP_PER_SOURCE);
	if (!query.trim() || cap === 0 || options.signal?.aborted) return emptyResult();
	if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0))
		return emptyResult("timeout");
	const scanned = options.globalMemoryDir ? scanMemoryDir(options.globalMemoryDir, "global") : [];
	const rawCwd = options.projectCwd?.trim() ?? "";
	const normCwd = rawCwd ? normalizeProjectPath(rawCwd) : "";
	if (normCwd && options.projectTrusted === true) {
		const base = tryOr(() => realpathSync.native(rawCwd)) ?? rawCwd;
		scanned.push(...scanMemoryDir(join(base, ".pi", "pi-core", "memory"), "project", normCwd));
	}
	const ids = new Set(options.frozenCoreProfileIds ?? []);
	const frozen = [...(options.frozenCoreProfileTexts ?? [])].map(normDedup).filter(Boolean);
	const eligible = scanned.filter(
		(e) =>
			!isFrozenDuplicate(e, ids, frozen) && !isForeignProjectCandidate(toCandidate(e, 0), options.projectCwd),
	);
	if (eligible.length === 0) return emptyResult();
	const texts = eligible.map((e) => [e.title, e.summary].filter(Boolean).join(" "));
	const [bm25, vecOut] = [bm25Scores(query, texts), await computeVectorScores(query, eligible, options)];
	const vecScores = vecOut.scores ?? new Map<number, number>();
	const [nowMs, needTmp, rrf] = [Date.now(), Boolean(options.needTemporal), new Map<number, number>()];
	const bmArm = eligible.map((_, i) => ({ i, s: bm25[i] ?? 0, c: lexicalCoverage(query, texts[i] ?? "") }));
	const vecArm = eligible.map((_, i) => ({ i, s: vecScores.get(i) ?? 0 }));
	const recArm = eligible.map((e, i) => ({ i, s: recencyScore(e, nowMs) }));
	addRrfArm(rrf, bmArm, 1.0);
	addRrfArm(rrf, vecArm, 1.0);
	addRrfArm(rrf, recArm, needTmp ? 0.75 : 0.15);
	const candidates = eligible
		.map((entry, i) => ({ entry, i, score: rrf.get(i) ?? 0, bm25: bm25[i] ?? 0, vec: vecScores.get(i) }))
		.filter((r) => r.bm25 > 0 || (r.vec ?? 0) > 0 || (needTmp && recencyScore(r.entry, nowMs) > 0))
		.sort((a, b) => b.score - a.score || (b.vec ?? 0) - (a.vec ?? 0) || b.bm25 - a.bm25 || a.i - b.i)
		.slice(0, cap)
		.map((r) => toCandidate(r.entry, r.bm25, r.vec));
	const reason = vecOut.reason ? { embeddingUnavailableReason: vecOut.reason } : {};
	return { candidates, degradedToLexical: vecOut.degraded, ...reason, vectorScoredCount: vecScores.size };
}
export function resolveMemoryVectorLookup(pi: Pick<ExtensionAPI, "events">) {
	const req: MemoryVectorLookupRequest = { v: 1 };
	try {
		pi.events.emit(MEMORY_VECTOR_LOOKUP_CHANNEL, req);
	} catch {
		return undefined;
	}
	return typeof req.vectorLookup === "function" ? req.vectorLookup : undefined;
}
/** Registers a `pi-core` Layer 1 memory recall provider on `VAULT_CANDIDATES_CHANNEL`. */
export function registerMemoryRecallProvider(
	pi: ExtensionAPI,
	baseOptions: Omit<MemoryRecallProviderOptions, "projectCwd" | "projectTrusted" | "needTemporal"> = {},
): () => void {
	const bus = pi.events as { on?: (ch: string, fn: (raw: unknown) => void) => (() => void) | undefined };
	const off = bus.on?.(VAULT_CANDIDATES_CHANNEL, (raw) => {
		const req = raw as RecallCandidatesRequest | undefined;
		if (req?.v !== 1 || typeof req.add !== "function") return;
		const vectorLookup = baseOptions.vectorLookup ?? resolveMemoryVectorLookup(pi);
		const work = collectMemoryRecallCandidates(req.query, {
			...baseOptions,
			projectCwd: req.cwd,
			projectTrusted: req.projectTrusted,
			needTemporal: req.needTemporal,
			embedder: baseOptions.embedder ?? resolveRecallVectorEmbedder(pi),
			...(vectorLookup ? { vectorLookup } : {}),
		})
			.then((res) => res.candidates.length > 0 && req.add(res.candidates))
			.catch(() => undefined);
		req.waitUntil?.(work);
	});
	const dispose = () => void (typeof off === "function" && off());
	(pi as { on?: (ev: string, fn: () => void) => void }).on?.("session_shutdown", dispose);
	return dispose;
}
