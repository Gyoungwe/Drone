import { REDACTED, redactSecrets, stripUrlCredentialsAndQuery } from "@gyoungwe/drone-contracts";
import type {
	LocalEmbedRuntimeState,
	LocalEmbedStatusSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type { EventBus } from "./host-events";

export const LOCAL_EMBED_BRIDGE_CHANNEL = "drone:harness/local-embed/v1";
export const SKILL_VECTOR_SCORER_CHANNEL = "drone:harness/skill-vector-scorer/v1";
export const MEMORY_ACCESS_RECORD_CHANNEL = "drone:harness/memory-access/v1";
export const PI_KNOWLEDGE_LOCAL_EMBED_CHANNEL = "pi-knowledge:local-embed/v1";

export const DEFAULT_LOCAL_EMBED_MODEL = "multilingual-e5-small";
export const LOCAL_EMBED_MODEL_DIMENSIONS = {
	"multilingual-e5-small": 384,
	"bge-small-zh-v1.5": 512,
} as const;
export type AllowedLocalEmbedModelId = keyof typeof LOCAL_EMBED_MODEL_DIMENSIONS;
export const ALLOWED_LOCAL_EMBED_MODELS: ReadonlySet<string> = new Set(
	Object.keys(LOCAL_EMBED_MODEL_DIMENSIONS),
);
export const DEFAULT_LOCAL_EMBED_DIM = LOCAL_EMBED_MODEL_DIMENSIONS[DEFAULT_LOCAL_EMBED_MODEL];

export function dimensionForLocalEmbedModel(modelId?: string): number {
	const trimmed = modelId?.trim();
	if (trimmed && Object.hasOwn(LOCAL_EMBED_MODEL_DIMENSIONS, trimmed)) {
		return LOCAL_EMBED_MODEL_DIMENSIONS[trimmed as AllowedLocalEmbedModelId];
	}
	return DEFAULT_LOCAL_EMBED_DIM;
}

const HF_TOKEN_RE = /\bhf_[A-Za-z0-9_-]{8,}\b/g;
const LOCAL_PATH_RE =
	/(?:\\\\\?\\[A-Za-z]:[\\/]|\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9._$-]+\\|[A-Za-z]:[\\/]|\/(?:Users|home|private|tmp|var|etc|opt)\/)[^\s"'<>|]+/gi;

function stripAnsiAndControls(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code === 0x1b) {
			const next = value.charCodeAt(i + 1);
			if (next === 0x5b) {
				let j = i + 2;
				while (j < value.length && value.charCodeAt(j) >= 0x20 && value.charCodeAt(j) <= 0x3f) j += 1;
				i = j < value.length ? j : value.length - 1;
				continue;
			}
			if (next === 0x5d) {
				let j = i + 2;
				while (j < value.length) {
					const c = value.charCodeAt(j);
					if (c === 0x07) break;
					if (c === 0x1b && value.charCodeAt(j + 1) === 0x5c) {
						j += 1;
						break;
					}
					j += 1;
				}
				i = j;
				continue;
			}
			i += 1;
			continue;
		}
		out += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : value[i];
	}
	return out;
}

export function sanitizeLocalEmbedError(error: unknown, fallback = "install-failed"): string {
	const raw = error instanceof Error ? error.message : typeof error === "string" ? error : fallback;
	const stripped = stripAnsiAndControls(raw);
	const noUrlSecrets = stripUrlCredentialsAndQuery(stripped);
	const redacted = redactSecrets(noUrlSecrets, undefined, REDACTED, { highEntropy: false })
		.replaceAll(HF_TOKEN_RE, REDACTED)
		.replaceAll(LOCAL_PATH_RE, "[本地路径]")
		.replaceAll(/\s+/g, " ")
		.trim();
	return (redacted || fallback).slice(0, 200);
}

const VALID_RUNTIME_STATES = new Set<LocalEmbedRuntimeState>([
	"not-installed",
	"installing",
	"ready-idle",
	"running",
	"error",
]);

export type EmbedTextOptions = {
	readonly role?: "query" | "passage";
	readonly signal?: AbortSignal;
	readonly timeoutMs?: number;
};

export interface HostRecallVectorEmbedder {
	readonly dimension?: number;
	embedTexts(
		texts: readonly string[],
		options?: EmbedTextOptions,
	): Promise<{
		readonly vectors: readonly (readonly number[] | Float32Array)[];
		readonly dimension?: number;
		readonly model?: string;
	}>;
}

export interface HostSkillVectorScorer {
	readonly dimension?: number;
	embedQuery(query: string): Promise<Float32Array | undefined>;
	embedSkill(skill: {
		readonly name: string;
		readonly description: string;
		readonly brief: string;
		readonly domain: string;
	}): Promise<Float32Array | undefined>;
}

export interface HostLocalEmbeddingLike {
	embedTexts(
		texts: readonly string[],
		options?: EmbedTextOptions,
	): Promise<{ readonly vectors: number[][]; readonly dimension?: number; readonly model?: string }>;
	getLocalEmbeddingStatus(): Promise<HostLocalEmbeddingRawStatus>;
	getDiagnostics?(): HostLocalEmbedDiagnostics;
	ensureLocalEmbeddingInstalled?(): Promise<HostLocalEmbeddingRawStatus>;
	updateLocalEmbedding?(): Promise<HostLocalEmbeddingRawStatus>;
	onProgress?(cb: (status: HostLocalEmbeddingRawStatus) => void): () => void;
	getWorkerPid?(): number | null;
	clearCache?(): void;
	dispose(): Promise<void>;
}

export function safeInvoke(fn: (() => void) | null | undefined): void {
	try {
		fn?.();
	} catch {
		/* isolate callback/cleanup failures */
	}
}

export function safeRead<T>(fn: () => T, fallback: T): T {
	try {
		return fn();
	} catch {
		return fallback;
	}
}

export interface HostLocalEmbedDiagnostics {
	readonly embedCallCount?: number;
	readonly embedTimeoutCount?: number;
	readonly embedTimeoutRate?: number;
	readonly cacheHitCount?: number;
	readonly inFlightDedupCount?: number;
}

export interface HostLocalEmbeddingRawStatus extends HostLocalEmbedDiagnostics {
	readonly provider?: "local" | "none";
	readonly installed: boolean;
	readonly modelId?: string;
	readonly dimension?: number;
	readonly diskBytes?: number;
	readonly state?: LocalEmbedRuntimeState;
	readonly downloading?: boolean;
	readonly progressPct?: number;
	readonly progress?: {
		readonly percent?: number;
		readonly downloadedBytes?: number;
		readonly totalBytes?: number;
	};
	readonly degradedToLexical?: boolean;
	readonly error?: string;
	readonly embeddingUnavailableReason?: string;
	readonly downloadError?: string;
}

const nonNegNum = (v: unknown, fallback = 0): number =>
	typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
const clampPct = (n: number): number => Math.min(100, Math.max(0, Math.round(n)));
const cleanStr = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

export function toFiniteFloat32Vector(
	raw: readonly number[] | undefined,
	dim: number,
): Float32Array | undefined {
	if (!Array.isArray(raw) || raw.length !== dim) return undefined;
	const out = new Float32Array(dim);
	let sq = 0;
	for (let i = 0; i < dim; i += 1) {
		const val = raw[i] ?? Number.NaN;
		if (!Number.isFinite(val)) return undefined;
		out[i] = val;
		sq += val * val;
	}
	return sq > 0 ? out : undefined;
}

function computeProgressPct(raw: HostLocalEmbeddingRawStatus): number | undefined {
	if (typeof raw.progressPct === "number" && Number.isFinite(raw.progressPct))
		return clampPct(raw.progressPct);
	const p = raw.progress;
	if (!p) return undefined;
	if (typeof p.percent === "number" && Number.isFinite(p.percent)) return clampPct(p.percent);
	if (
		typeof p.downloadedBytes === "number" &&
		Number.isFinite(p.downloadedBytes) &&
		p.downloadedBytes >= 0 &&
		typeof p.totalBytes === "number" &&
		Number.isFinite(p.totalBytes) &&
		p.totalBytes > 0
	) {
		return clampPct((p.downloadedBytes / p.totalBytes) * 100);
	}
	return undefined;
}

export function unavailableLocalEmbedStatus(
	reason = "service-unavailable",
	modelId = DEFAULT_LOCAL_EMBED_MODEL,
): LocalEmbedStatusSnapshot {
	const resolvedModelId = cleanStr(modelId) || DEFAULT_LOCAL_EMBED_MODEL;
	return {
		provider: "none",
		modelId: resolvedModelId,
		dimension: dimensionForLocalEmbedModel(resolvedModelId),
		installed: false,
		downloading: false,
		state: "not-installed",
		degradedToLexical: true,
		embeddingUnavailableReason: reason,
		embedTimeoutCount: 0,
		embedTimeoutRate: 0,
		cacheHitCount: 0,
		inFlightDedupCount: 0,
		workerPid: null,
	};
}

/** Normalizes raw `pi-fastbrain` embedding status + diagnostics into a flat JSON `LocalEmbedStatusSnapshot`. */
export function toLocalEmbedStatusSnapshot(
	raw: HostLocalEmbeddingRawStatus,
	diag?: HostLocalEmbedDiagnostics,
	workerPid?: number | null,
): LocalEmbedStatusSnapshot {
	const modelId = cleanStr(raw.modelId) || DEFAULT_LOCAL_EMBED_MODEL;
	const installed = Boolean(raw.installed);
	const state = raw.state && VALID_RUNTIME_STATES.has(raw.state) ? raw.state : undefined;
	const downloading = typeof raw.downloading === "boolean" ? raw.downloading : state === "installing";
	const rawErr = cleanStr(raw.error);
	const downloadError = cleanStr(raw.downloadError) ?? (state === "error" ? rawErr : undefined);
	const unavailableReason =
		cleanStr(raw.embeddingUnavailableReason) ?? rawErr ?? (!installed ? "not-installed" : undefined);
	const degradedToLexical =
		typeof raw.degradedToLexical === "boolean"
			? raw.degradedToLexical
			: !installed || state === "error" || Boolean(unavailableReason || downloadError);
	const progressPct = computeProgressPct(raw);
	const embedCallCount = raw.embedCallCount ?? diag?.embedCallCount;
	const dim =
		typeof raw.dimension === "number" && Number.isInteger(raw.dimension) && raw.dimension > 0
			? raw.dimension
			: dimensionForLocalEmbedModel(modelId);
	const safePid =
		workerPid === undefined
			? undefined
			: typeof workerPid === "number" && Number.isInteger(workerPid) && workerPid > 0
				? workerPid
				: null;
	return {
		provider: raw.provider === "none" ? "none" : "local",
		modelId,
		dimension: dim,
		installed,
		downloading,
		...(progressPct !== undefined ? { progressPct } : {}),
		...(state ? { state } : {}),
		degradedToLexical,
		...(unavailableReason ? { embeddingUnavailableReason: unavailableReason } : {}),
		...(downloadError ? { downloadError } : {}),
		...(embedCallCount !== undefined ? { embedCallCount: nonNegNum(embedCallCount) } : {}),
		embedTimeoutCount: nonNegNum(raw.embedTimeoutCount ?? diag?.embedTimeoutCount),
		embedTimeoutRate: nonNegNum(raw.embedTimeoutRate ?? diag?.embedTimeoutRate),
		cacheHitCount: nonNegNum(raw.cacheHitCount ?? diag?.cacheHitCount),
		inFlightDedupCount: nonNegNum(raw.inFlightDedupCount ?? diag?.inFlightDedupCount),
		...(raw.diskBytes !== undefined ? { diskBytes: nonNegNum(raw.diskBytes) } : {}),
		...(safePid !== undefined ? { workerPid: safePid } : {}),
	};
}

export function attachLocalEmbedEventBus(
	bridge: {
		createRecallEmbedder(): HostRecallVectorEmbedder | undefined;
		createSkillVectorScorer(): HostSkillVectorScorer | undefined;
		createKnowledgeLocalEmbedder(): unknown;
	},
	bus: EventBus,
	options?: {
		readonly recordAccess?: (
			keys: readonly string[],
			candidates?: readonly Record<string, unknown>[],
		) => Promise<void> | void;
	},
): () => void {
	const isObj = (v: unknown): v is Record<string, unknown> =>
		Boolean(v) && typeof v === "object" && !Array.isArray(v);
	const onV1 = (ch: string, fn: (raw: Record<string, unknown>) => void) =>
		bus.on(ch, (raw) => {
			if (isObj(raw) && raw.v === 1) fn(raw);
		});
	const bindings: Array<[string, string, () => unknown]> = [
		[LOCAL_EMBED_BRIDGE_CHANNEL, "embedder", () => bridge.createRecallEmbedder()],
		[SKILL_VECTOR_SCORER_CHANNEL, "scorer", () => bridge.createSkillVectorScorer()],
		[PI_KNOWLEDGE_LOCAL_EMBED_CHANNEL, "embedder", () => bridge.createKnowledgeLocalEmbedder()],
	];
	const offs = [
		...bindings.map(([ch, key, getter]) =>
			onV1(ch, (r) => {
				r[key] = getter();
			}),
		),
		onV1(MEMORY_ACCESS_RECORD_CHANNEL, (r) => {
			if (!options?.recordAccess || !Array.isArray(r.keys)) return;
			const keys = r.keys.filter((k): k is string => typeof k === "string" && k.length > 0);
			if (keys.length === 0) return;
			const cands = Array.isArray(r.candidates) ? r.candidates.filter(isObj) : undefined;
			safeInvoke(() => {
				const call = cands ? options.recordAccess?.(keys, cands) : options.recordAccess?.(keys);
				void Promise.resolve(call).catch(() => undefined);
			});
		}),
	];
	return () => {
		for (const off of offs) off();
	};
}
