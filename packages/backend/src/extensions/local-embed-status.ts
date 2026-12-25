import type {
	LocalEmbedRuntimeState,
	LocalEmbedStatusSnapshot,
} from "@gyoungwe/drone-contracts/nsh-protocol";

export const DEFAULT_LOCAL_EMBED_MODEL = "multilingual-e5-small";
export const DEFAULT_LOCAL_EMBED_DIM = 384;

const VALID_RUNTIME_STATES = new Set<LocalEmbedRuntimeState>([
	"not-installed",
	"installing",
	"ready-idle",
	"running",
	"error",
]);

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

export function unavailableLocalEmbedStatus(reason = "service-unavailable"): LocalEmbedStatusSnapshot {
	return {
		provider: "none",
		modelId: DEFAULT_LOCAL_EMBED_MODEL,
		dimension: DEFAULT_LOCAL_EMBED_DIM,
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
			: DEFAULT_LOCAL_EMBED_DIM;
	const safePid =
		workerPid === undefined
			? undefined
			: typeof workerPid === "number" && Number.isInteger(workerPid) && workerPid > 0
				? workerPid
				: null;
	return {
		provider: raw.provider === "none" ? "none" : "local",
		modelId: cleanStr(raw.modelId) || DEFAULT_LOCAL_EMBED_MODEL,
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
