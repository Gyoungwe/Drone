import type {
	LocalEmbedRuntimeState,
	LocalEmbedStatusSnapshot,
	LocalEmbedUnloadResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type { EventBus } from "./host-events";

export const LOCAL_EMBED_BRIDGE_CHANNEL = "drone:harness/local-embed/v1";
export const SKILL_VECTOR_SCORER_CHANNEL = "drone:harness/skill-vector-scorer/v1";
export const MEMORY_ACCESS_RECORD_CHANNEL = "drone:harness/memory-access/v1";
export const PI_KNOWLEDGE_LOCAL_EMBED_CHANNEL = "pi-knowledge:local-embed/v1";
const DEFAULT_LOCAL_EMBED_MODEL = "multilingual-e5-small";
const DEFAULT_LOCAL_EMBED_DIM = 384;

export interface HostRecallVectorEmbedder {
	readonly dimension?: number;
	embedTexts(
		texts: readonly string[],
		options?: {
			readonly role?: "query" | "passage";
			readonly signal?: AbortSignal;
			readonly timeoutMs?: number;
		},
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

export interface HostLocalEmbeddingLike {
	embedTexts(
		texts: readonly string[],
		options?: {
			readonly role?: "query" | "passage";
			readonly signal?: AbortSignal;
			readonly timeoutMs?: number;
		},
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

const finiteNum = (v: unknown, fallback = 0): number =>
	typeof v === "number" && Number.isFinite(v) ? v : fallback;
const clampPct = (n: number): number => Math.min(100, Math.max(0, Math.round(n)));

function computeProgressPct(raw: HostLocalEmbeddingRawStatus): number | undefined {
	if (typeof raw.progressPct === "number" && Number.isFinite(raw.progressPct))
		return clampPct(raw.progressPct);
	const p = raw.progress;
	if (!p) return undefined;
	if (typeof p.percent === "number" && Number.isFinite(p.percent)) return clampPct(p.percent);
	if (typeof p.downloadedBytes === "number" && typeof p.totalBytes === "number" && p.totalBytes > 0) {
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
	const downloading = typeof raw.downloading === "boolean" ? raw.downloading : raw.state === "installing";
	const downloadError = raw.downloadError ?? (raw.state === "error" ? raw.error : undefined);
	const unavailableReason =
		raw.embeddingUnavailableReason ??
		(raw.state === "error" ? raw.error : !installed ? "not-installed" : undefined);
	const degradedToLexical =
		typeof raw.degradedToLexical === "boolean"
			? raw.degradedToLexical
			: !installed || raw.state === "error" || Boolean(unavailableReason || downloadError);
	const progressPct = computeProgressPct(raw);
	const embedCallCount = raw.embedCallCount ?? diag?.embedCallCount;
	return {
		provider: raw.provider ?? "local",
		modelId: raw.modelId?.trim() || DEFAULT_LOCAL_EMBED_MODEL,
		dimension: finiteNum(raw.dimension, DEFAULT_LOCAL_EMBED_DIM) || DEFAULT_LOCAL_EMBED_DIM,
		installed,
		downloading,
		...(progressPct !== undefined ? { progressPct } : {}),
		...(raw.state ? { state: raw.state } : {}),
		degradedToLexical,
		...(unavailableReason ? { embeddingUnavailableReason: unavailableReason } : {}),
		...(downloadError ? { downloadError } : {}),
		...(embedCallCount !== undefined ? { embedCallCount: finiteNum(embedCallCount) } : {}),
		embedTimeoutCount: finiteNum(raw.embedTimeoutCount ?? diag?.embedTimeoutCount),
		embedTimeoutRate: finiteNum(raw.embedTimeoutRate ?? diag?.embedTimeoutRate),
		cacheHitCount: finiteNum(raw.cacheHitCount ?? diag?.cacheHitCount),
		inFlightDedupCount: finiteNum(raw.inFlightDedupCount ?? diag?.inFlightDedupCount),
		...(raw.diskBytes !== undefined ? { diskBytes: finiteNum(raw.diskBytes) } : {}),
		...(workerPid !== undefined ? { workerPid } : {}),
	};
}

/** Host-level singleton bridge for the local 384-dim embedding worker (`__local__`). */
export class HostLocalEmbedBridge {
	private inFlightInstall: Promise<LocalEmbedStatusSnapshot> | null = null;
	private disposed = false;

	constructor(private readonly service: HostLocalEmbeddingLike | undefined) {}

	private snapshotFrom(raw: HostLocalEmbeddingRawStatus): LocalEmbedStatusSnapshot {
		return toLocalEmbedStatusSnapshot(
			raw,
			this.service?.getDiagnostics?.(),
			this.service?.getWorkerPid?.() ?? null,
		);
	}

	async getStatusSnapshot(): Promise<LocalEmbedStatusSnapshot> {
		if (this.disposed) return unavailableLocalEmbedStatus("disposed");
		if (!this.service) return unavailableLocalEmbedStatus("service-unavailable");
		try {
			return this.snapshotFrom(await this.service.getLocalEmbeddingStatus());
		} catch (error) {
			const msg = error instanceof Error ? error.message.slice(0, 160) : "status-error";
			return unavailableLocalEmbedStatus(msg || "status-error");
		}
	}

	private async runInstallOp(
		op: () => Promise<HostLocalEmbeddingRawStatus>,
		onProgress?: (status: LocalEmbedStatusSnapshot) => void,
	): Promise<LocalEmbedStatusSnapshot> {
		if (!this.inFlightInstall) {
			const unsub =
				onProgress && this.service?.onProgress
					? this.service.onProgress((raw) => onProgress(this.snapshotFrom(raw)))
					: undefined;
			this.inFlightInstall = op()
				.then((raw) => this.snapshotFrom(raw))
				.finally(() => {
					unsub?.();
					this.inFlightInstall = null;
				});
		}
		return this.inFlightInstall;
	}

	async install(onProgress?: (status: LocalEmbedStatusSnapshot) => void): Promise<LocalEmbedStatusSnapshot> {
		const svc = this.service;
		const installer = svc?.ensureLocalEmbeddingInstalled;
		if (this.disposed || !svc || !installer) return unavailableLocalEmbedStatus("install-unavailable");
		return this.runInstallOp(() => installer.call(svc), onProgress);
	}

	async update(onProgress?: (status: LocalEmbedStatusSnapshot) => void): Promise<LocalEmbedStatusSnapshot> {
		const svc = this.service;
		const updater = svc?.updateLocalEmbedding ?? svc?.ensureLocalEmbeddingInstalled;
		if (this.disposed || !svc || !updater) return unavailableLocalEmbedStatus("update-unavailable");
		return this.runInstallOp(() => updater.call(svc), onProgress);
	}

	async unload(): Promise<LocalEmbedUnloadResult> {
		if (!this.service) return { unloaded: false, status: unavailableLocalEmbedStatus("service-unavailable") };
		this.service.clearCache?.();
		await this.service.dispose();
		return { unloaded: true, status: await this.getStatusSnapshot() };
	}

	createRecallEmbedder(): HostRecallVectorEmbedder | undefined {
		const svc = this.service;
		if (!svc || this.disposed) return undefined;
		return {
			dimension: DEFAULT_LOCAL_EMBED_DIM,
			embedTexts: (texts, options) => svc.embedTexts(texts, options),
		};
	}

	createSkillVectorScorer(): HostSkillVectorScorer | undefined {
		const svc = this.service;
		if (!svc || this.disposed) return undefined;
		const embedOne = async (text: string, role: "query" | "passage"): Promise<Float32Array | undefined> => {
			const trimmed = text.trim();
			if (!trimmed) return undefined;
			try {
				const res = await svc.embedTexts([trimmed], { role });
				const vec = res.vectors[0];
				return vec && vec.length === DEFAULT_LOCAL_EMBED_DIM ? Float32Array.from(vec) : undefined;
			} catch {
				return undefined;
			}
		};
		return {
			dimension: DEFAULT_LOCAL_EMBED_DIM,
			embedQuery: (query) => embedOne(query, "query"),
			embedSkill: (skill) =>
				embedOne([skill.name, skill.description, skill.brief].filter(Boolean).join(" "), "passage"),
		};
	}

	createKnowledgeLocalEmbedder() {
		const svc = this.service;
		if (!svc || this.disposed) return undefined;
		return (texts: string[], options: { model: string; role: "query" | "passage"; signal?: AbortSignal }) =>
			svc.embedTexts(texts, { role: options.role, signal: options.signal });
	}

	createSleepEmbedder() {
		const svc = this.service;
		if (!svc || this.disposed) return undefined;
		return async (texts: readonly string[], options: { readonly role: "passage" }) => {
			const res = await svc.embedTexts(texts, { role: options.role });
			const dim = res.dimension ?? res.vectors[0]?.length ?? DEFAULT_LOCAL_EMBED_DIM;
			return {
				vectors: res.vectors.map((vec) => Float32Array.from(vec)),
				fingerprint: `local:${res.model ?? DEFAULT_LOCAL_EMBED_MODEL}:${dim}`,
				dimension: dim,
			};
		};
	}

	attachToEventBus(
		bus: EventBus,
		options?: { readonly recordAccess?: (keys: readonly string[]) => Promise<void> | void },
	): () => void {
		const isObj = (v: unknown): v is Record<string, unknown> =>
			Boolean(v) && typeof v === "object" && !Array.isArray(v);
		const offs = [
			bus.on(LOCAL_EMBED_BRIDGE_CHANNEL, (raw) => {
				if (isObj(raw) && raw.v === 1) raw.embedder = this.createRecallEmbedder();
			}),
			bus.on(SKILL_VECTOR_SCORER_CHANNEL, (raw) => {
				if (isObj(raw) && raw.v === 1) raw.scorer = this.createSkillVectorScorer();
			}),
			bus.on(PI_KNOWLEDGE_LOCAL_EMBED_CHANNEL, (raw) => {
				if (isObj(raw) && raw.v === 1) raw.embedder = this.createKnowledgeLocalEmbedder();
			}),
			bus.on(MEMORY_ACCESS_RECORD_CHANNEL, (raw) => {
				if (!options?.recordAccess || !isObj(raw) || raw.v !== 1 || !Array.isArray(raw.keys)) return;
				const keys = raw.keys.filter((k): k is string => typeof k === "string" && k.length > 0);
				if (keys.length === 0) return;
				try {
					void Promise.resolve(options.recordAccess(keys)).catch(() => undefined);
				} catch {
					// Isolate access-stats persistence errors.
				}
			}),
		];
		return () => {
			for (const off of offs) off();
		};
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await this.service?.dispose().catch(() => undefined);
	}
}

const bridgesByFastbrain = new WeakMap<object, HostLocalEmbedBridge>();

export function sharedLocalEmbedBridgeFor(
	fastbrain: { readonly localEmbedding?: HostLocalEmbeddingLike } | undefined,
): HostLocalEmbedBridge {
	if (!fastbrain) return new HostLocalEmbedBridge(undefined);
	let bridge = bridgesByFastbrain.get(fastbrain);
	if (!bridge) {
		bridge = new HostLocalEmbedBridge(fastbrain.localEmbedding);
		bridgesByFastbrain.set(fastbrain, bridge);
	}
	return bridge;
}

export {
	type HostSleepHygieneLike,
	SleepHygieneIdleScheduler,
	type SleepHygieneIdleSchedulerOptions,
} from "./sleep-hygiene-scheduler";
