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

function sanitizeInstallError(error: unknown): string {
	const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "install-failed";
	const cleaned = Array.from(raw, (ch) => (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f ? " " : ch))
		.join("")
		.replaceAll(/\s+/g, " ")
		.trim();
	return (cleaned || "install-failed").slice(0, 200);
}

function safeInvoke(fn: (() => void) | null | undefined): void {
	try {
		fn?.();
	} catch {
		/* isolate callback/cleanup failures */
	}
}

type EmbedTextOptions = {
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

/** Host-level singleton bridge for the local 384-dim embedding worker (`__local__`). */
export class HostLocalEmbedBridge {
	private inFlightInstall: Promise<LocalEmbedStatusSnapshot> | null = null;
	private inFlightModelId: string | null = null;
	private inFlightUnload: Promise<LocalEmbedUnloadResult> | null = null;
	private activeUnsub: (() => void) | null = null;
	private readonly progressListeners = new Set<(status: LocalEmbedStatusSnapshot) => void>();
	private disposed = false;
	private unloaded = false;
	private currentModelId: string | undefined;

	constructor(
		private service: HostLocalEmbeddingLike | undefined,
		private readonly createService?: (modelId?: string) => HostLocalEmbeddingLike,
		private readonly saveSelectedModel?: (modelId: string) => void,
	) {}

	private snapshotFrom(raw: HostLocalEmbeddingRawStatus, fallbackModelId?: string): LocalEmbedStatusSnapshot {
		const normalizedRaw =
			fallbackModelId && !raw.modelId?.trim() ? { ...raw, modelId: fallbackModelId } : raw;
		const snap = toLocalEmbedStatusSnapshot(
			normalizedRaw,
			this.service?.getDiagnostics?.(),
			this.service?.getWorkerPid?.() ?? null,
		);
		if (snap.modelId) this.currentModelId = snap.modelId;
		return snap;
	}

	private emitProgress(snap: LocalEmbedStatusSnapshot): void {
		if (this.disposed) return;
		for (const cb of this.progressListeners) safeInvoke(() => cb(snap));
	}

	private async switchServiceIfNeeded(requestedModelId?: string): Promise<void> {
		if (this.inFlightUnload) await this.inFlightUnload.catch(() => undefined);
		if (this.disposed || !this.createService) return;
		if (requestedModelId) {
			const active =
				this.currentModelId ??
				(await this.service?.getLocalEmbeddingStatus().catch(() => undefined))?.modelId?.trim() ??
				DEFAULT_LOCAL_EMBED_MODEL;
			if (!this.unloaded && active === requestedModelId) {
				this.currentModelId = active;
				return;
			}
			await this.service?.dispose().catch(() => undefined);
			if (this.disposed) return;
			this.currentModelId = requestedModelId;
		} else if (!this.unloaded) {
			return;
		}
		this.service = this.createService(this.currentModelId);
		this.unloaded = false;
	}

	private async executeInstallOp(
		mode: "install" | "update",
		targetModelId: string,
		requestedModelId: string | undefined,
		needsAsyncPrep: boolean,
	): Promise<LocalEmbedStatusSnapshot> {
		try {
			if (needsAsyncPrep) {
				await this.switchServiceIfNeeded(requestedModelId);
				if (this.disposed) return unavailableLocalEmbedStatus("disposed");
				this.activeUnsub =
					this.service?.onProgress?.((raw) => this.emitProgress(this.snapshotFrom(raw, targetModelId))) ??
					null;
			}
			const svc = this.service;
			const action =
				mode === "update"
					? (svc?.updateLocalEmbedding ?? svc?.ensureLocalEmbeddingInstalled)
					: svc?.ensureLocalEmbeddingInstalled;
			if (this.disposed || !svc || !action) {
				return unavailableLocalEmbedStatus(mode === "update" ? "update-unavailable" : "install-unavailable");
			}
			const snap = this.snapshotFrom(await action.call(svc), targetModelId);
			this.unloaded = false;
			if (snap.installed && !snap.downloadError) safeInvoke(() => this.saveSelectedModel?.(snap.modelId));
			return snap;
		} catch (error) {
			const errSnap = this.snapshotFrom(
				{ installed: false, state: "error", modelId: targetModelId, error: sanitizeInstallError(error) },
				targetModelId,
			);
			this.emitProgress(errSnap);
			return errSnap;
		}
	}

	async getStatusSnapshot(): Promise<LocalEmbedStatusSnapshot> {
		if (this.disposed) return unavailableLocalEmbedStatus("disposed");
		if (!this.service) return unavailableLocalEmbedStatus("service-unavailable");
		if (this.unloaded) return unavailableLocalEmbedStatus("unloaded");
		try {
			return this.snapshotFrom(await this.service.getLocalEmbeddingStatus());
		} catch (error) {
			return unavailableLocalEmbedStatus(
				(error instanceof Error ? error.message.slice(0, 160) : "") || "status-error",
			);
		}
	}

	private async runInstallOp(
		mode: "install" | "update",
		onProgress?: (status: LocalEmbedStatusSnapshot) => void,
		requestedModelId?: string,
	): Promise<LocalEmbedStatusSnapshot> {
		while (this.inFlightInstall) {
			if (!requestedModelId || !this.inFlightModelId || requestedModelId === this.inFlightModelId) {
				if (onProgress) this.progressListeners.add(onProgress);
				try {
					return await this.inFlightInstall;
				} finally {
					if (onProgress) this.progressListeners.delete(onProgress);
				}
			}
			await this.inFlightInstall.catch(() => undefined);
		}
		if (this.disposed) return unavailableLocalEmbedStatus("disposed");
		const targetModelId = requestedModelId ?? this.currentModelId ?? DEFAULT_LOCAL_EMBED_MODEL;
		const needsAsyncPrep = Boolean(
			this.inFlightUnload || this.unloaded || (requestedModelId && this.createService),
		);
		if (onProgress) this.progressListeners.add(onProgress);
		this.inFlightModelId = targetModelId;
		if (!needsAsyncPrep) {
			this.activeUnsub =
				this.service?.onProgress?.((raw) => this.emitProgress(this.snapshotFrom(raw, targetModelId))) ?? null;
		}
		this.inFlightInstall = this.executeInstallOp(
			mode,
			targetModelId,
			requestedModelId,
			needsAsyncPrep,
		).finally(() => {
			const off = this.activeUnsub;
			this.activeUnsub = null;
			this.inFlightInstall = null;
			this.inFlightModelId = null;
			safeInvoke(off);
		});
		try {
			return await this.inFlightInstall;
		} finally {
			if (onProgress) this.progressListeners.delete(onProgress);
		}
	}

	install(onProgress?: (s: LocalEmbedStatusSnapshot) => void, options?: { readonly modelId?: string }) {
		return this.runInstallOp("install", onProgress, options?.modelId?.trim() || undefined);
	}

	update(onProgress?: (s: LocalEmbedStatusSnapshot) => void, options?: { readonly modelId?: string }) {
		return this.runInstallOp("update", onProgress, options?.modelId?.trim() || undefined);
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
				this.unloaded = !(this.createService && !this.disposed);
				if (!this.unloaded) this.service = this.createService?.(this.currentModelId);
				return { unloaded: true, status: await this.getStatusSnapshot() };
			})().finally(() => {
				this.inFlightUnload = null;
			});
		}
		return this.inFlightUnload;
	}

	private requireActiveService(): HostLocalEmbeddingLike {
		if (this.disposed || this.unloaded || !this.service) {
			throw new Error("Local embedding service unavailable");
		}
		return this.service;
	}

	private embedWithActive(texts: readonly string[], options?: EmbedTextOptions) {
		return Promise.resolve().then(() => this.requireActiveService().embedTexts(texts, options));
	}

	createRecallEmbedder(): HostRecallVectorEmbedder | undefined {
		if (!this.service || this.disposed) return undefined;
		return { dimension: DEFAULT_LOCAL_EMBED_DIM, embedTexts: (t, o) => this.embedWithActive(t, o) };
	}

	createSkillVectorScorer(): HostSkillVectorScorer | undefined {
		if (!this.service || this.disposed) return undefined;
		const embedOne = async (text: string, role: "query" | "passage"): Promise<Float32Array | undefined> => {
			const trimmed = text.trim();
			if (!trimmed) return undefined;
			const res = await this.requireActiveService().embedTexts([trimmed], {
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
		return (t: string[], o: { model: string; role: "query" | "passage"; signal?: AbortSignal }) =>
			this.embedWithActive(t, { role: o.role, signal: o.signal });
	}

	createSleepEmbedder() {
		if (!this.service || this.disposed) return undefined;
		return async (texts: readonly string[], options: { readonly role: "passage" }) => {
			const res = await this.requireActiveService().embedTexts(texts, { role: options.role });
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
		const onV1 = (ch: string, fn: (raw: Record<string, unknown>) => void) =>
			bus.on(ch, (raw) => {
				if (isObj(raw) && raw.v === 1) fn(raw);
			});
		const bindings: Array<[string, string, () => unknown]> = [
			[LOCAL_EMBED_BRIDGE_CHANNEL, "embedder", () => this.createRecallEmbedder()],
			[SKILL_VECTOR_SCORER_CHANNEL, "scorer", () => this.createSkillVectorScorer()],
			[PI_KNOWLEDGE_LOCAL_EMBED_CHANNEL, "embedder", () => this.createKnowledgeLocalEmbedder()],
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

	async dispose(): Promise<void> {
		this.disposed = true;
		safeInvoke(this.activeUnsub);
		this.activeUnsub = null;
		this.progressListeners.clear();
		await this.service?.dispose().catch(() => undefined);
	}
}

const bridgesByFastbrain = new WeakMap<object, HostLocalEmbedBridge>();

export function sharedLocalEmbedBridgeFor(fastbrain?: {
	readonly localEmbedding?: HostLocalEmbeddingLike;
	readonly createLocalEmbedding?: (modelId?: string) => HostLocalEmbeddingLike;
	readonly saveSelectedModel?: (modelId: string) => void;
}): HostLocalEmbedBridge {
	if (!fastbrain) return new HostLocalEmbedBridge(undefined);
	const existing = bridgesByFastbrain.get(fastbrain);
	if (existing) return existing;
	const bridge = new HostLocalEmbedBridge(
		fastbrain.localEmbedding,
		fastbrain.createLocalEmbedding,
		fastbrain.saveSelectedModel,
	);
	bridgesByFastbrain.set(fastbrain, bridge);
	return bridge;
}

export {
	type HostSleepHygieneLike,
	SleepHygieneIdleScheduler,
	type SleepHygieneIdleSchedulerOptions,
} from "./sleep-hygiene-scheduler";
