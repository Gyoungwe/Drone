import type {
	LocalEmbedStatusSnapshot,
	LocalEmbedUnloadResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type { EventBus } from "./host-events";
import {
	DEFAULT_LOCAL_EMBED_DIM,
	DEFAULT_LOCAL_EMBED_MODEL,
	type HostLocalEmbedDiagnostics,
	type HostLocalEmbeddingRawStatus,
	toFiniteFloat32Vector,
	toLocalEmbedStatusSnapshot,
	unavailableLocalEmbedStatus,
} from "./local-embed-status";

export {
	type HostLocalEmbedDiagnostics,
	type HostLocalEmbeddingRawStatus,
	toLocalEmbedStatusSnapshot,
	unavailableLocalEmbedStatus,
} from "./local-embed-status";

export const LOCAL_EMBED_BRIDGE_CHANNEL = "drone:harness/local-embed/v1";
export const SKILL_VECTOR_SCORER_CHANNEL = "drone:harness/skill-vector-scorer/v1";
export const MEMORY_ACCESS_RECORD_CHANNEL = "drone:harness/memory-access/v1";
export const PI_KNOWLEDGE_LOCAL_EMBED_CHANNEL = "pi-knowledge:local-embed/v1";
const DEFAULT_SKILL_EMBED_TIMEOUT_MS = 1_500;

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

/** Host-level singleton bridge for the local 384-dim embedding worker (`__local__`). */
export class HostLocalEmbedBridge {
	private inFlightInstall: Promise<LocalEmbedStatusSnapshot> | null = null;
	private inFlightUnload: Promise<LocalEmbedUnloadResult> | null = null;
	private activeUnsub: (() => void) | null = null;
	private readonly progressListeners = new Set<(status: LocalEmbedStatusSnapshot) => void>();
	private disposed = false;
	private unloaded = false;

	constructor(
		private service: HostLocalEmbeddingLike | undefined,
		private readonly createService?: () => HostLocalEmbeddingLike,
	) {}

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
		if (this.unloaded) return unavailableLocalEmbedStatus("unloaded");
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
		if (this.inFlightUnload) await this.inFlightUnload.catch(() => undefined);
		if (this.disposed) return unavailableLocalEmbedStatus("disposed");
		if (onProgress) this.progressListeners.add(onProgress);
		try {
			if (!this.inFlightInstall) {
				const unsub =
					this.service?.onProgress?.((raw) => {
						if (this.disposed) return;
						const snap = this.snapshotFrom(raw);
						for (const cb of this.progressListeners) {
							try {
								cb(snap);
							} catch {
								// Isolate progress listener failures.
							}
						}
					}) ?? null;
				this.activeUnsub = unsub;
				this.inFlightInstall = Promise.resolve()
					.then(op)
					.then((raw) => {
						this.unloaded = false;
						return this.snapshotFrom(raw);
					})
					.finally(() => {
						const off = this.activeUnsub;
						this.activeUnsub = null;
						this.inFlightInstall = null;
						try {
							off?.();
						} catch {
							// Isolate unsubscribe failures so settled installs never reject.
						}
					});
			}
			return await this.inFlightInstall;
		} finally {
			if (onProgress) this.progressListeners.delete(onProgress);
		}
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
		if (this.disposed) return { unloaded: false, status: unavailableLocalEmbedStatus("disposed") };
		if (!this.service) return { unloaded: false, status: unavailableLocalEmbedStatus("service-unavailable") };
		if (this.inFlightInstall) return { unloaded: false, status: await this.getStatusSnapshot() };
		if (!this.inFlightUnload) {
			const svc = this.service;
			this.inFlightUnload = (async () => {
				svc.clearCache?.();
				await svc.dispose();
				if (this.createService && !this.disposed) {
					this.service = this.createService();
					this.unloaded = false;
				} else {
					this.unloaded = true;
				}
				return { unloaded: true, status: await this.getStatusSnapshot() };
			})().finally(() => {
				this.inFlightUnload = null;
			});
		}
		return this.inFlightUnload;
	}

	createRecallEmbedder(): HostRecallVectorEmbedder | undefined {
		if (!this.service || this.disposed) return undefined;
		return {
			dimension: DEFAULT_LOCAL_EMBED_DIM,
			embedTexts: (texts, options) => {
				if (this.disposed || this.unloaded || !this.service) {
					return Promise.reject(new Error("Local embedding service unavailable"));
				}
				return this.service.embedTexts(texts, options);
			},
		};
	}

	createSkillVectorScorer(): HostSkillVectorScorer | undefined {
		if (!this.service || this.disposed) return undefined;
		const embedOne = async (text: string, role: "query" | "passage"): Promise<Float32Array | undefined> => {
			const trimmed = text.trim();
			if (!trimmed) return undefined;
			if (this.disposed || this.unloaded || !this.service) {
				throw new Error("Local embedding service unavailable");
			}
			const res = await this.service.embedTexts([trimmed], {
				role,
				timeoutMs: DEFAULT_SKILL_EMBED_TIMEOUT_MS,
			});
			return toFiniteFloat32Vector(res?.vectors?.[0], DEFAULT_LOCAL_EMBED_DIM);
		};
		return {
			dimension: DEFAULT_LOCAL_EMBED_DIM,
			embedQuery: (query) => embedOne(query, "query"),
			embedSkill: (skill) =>
				embedOne([skill.name, skill.description, skill.brief].filter(Boolean).join(" "), "passage"),
		};
	}

	createKnowledgeLocalEmbedder() {
		if (!this.service || this.disposed) return undefined;
		return (texts: string[], options: { model: string; role: "query" | "passage"; signal?: AbortSignal }) => {
			if (this.disposed || this.unloaded || !this.service) {
				return Promise.reject(new Error("Local embedding service unavailable"));
			}
			return this.service.embedTexts(texts, { role: options.role, signal: options.signal });
		};
	}

	createSleepEmbedder() {
		if (!this.service || this.disposed) return undefined;
		return async (texts: readonly string[], options: { readonly role: "passage" }) => {
			if (this.disposed || this.unloaded || !this.service) {
				throw new Error("Local embedding service unavailable");
			}
			const res = await this.service.embedTexts(texts, { role: options.role });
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
		options?: {
			readonly recordAccess?: (
				keys: readonly string[],
				candidates?: readonly Record<string, unknown>[],
			) => Promise<void> | void;
		},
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
				const candidates = Array.isArray(raw.candidates) ? raw.candidates.filter(isObj) : undefined;
				try {
					const call = candidates ? options.recordAccess(keys, candidates) : options.recordAccess(keys);
					void Promise.resolve(call).catch(() => undefined);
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
		const off = this.activeUnsub;
		this.activeUnsub = null;
		try {
			off?.();
		} catch {
			// Isolate unsubscribe failures on dispose.
		}
		this.progressListeners.clear();
		await this.service?.dispose().catch(() => undefined);
	}
}

const bridgesByFastbrain = new WeakMap<object, HostLocalEmbedBridge>();

export function sharedLocalEmbedBridgeFor(
	fastbrain:
		| {
				readonly localEmbedding?: HostLocalEmbeddingLike;
				readonly createLocalEmbedding?: () => HostLocalEmbeddingLike;
		  }
		| undefined,
): HostLocalEmbedBridge {
	if (!fastbrain) return new HostLocalEmbedBridge(undefined);
	let bridge = bridgesByFastbrain.get(fastbrain);
	if (!bridge) {
		bridge = new HostLocalEmbedBridge(fastbrain.localEmbedding, fastbrain.createLocalEmbedding);
		bridgesByFastbrain.set(fastbrain, bridge);
	}
	return bridge;
}

export {
	type HostSleepHygieneLike,
	SleepHygieneIdleScheduler,
	type SleepHygieneIdleSchedulerOptions,
} from "./sleep-hygiene-scheduler";
