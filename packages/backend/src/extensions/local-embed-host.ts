import type {
	LocalEmbedStatusSnapshot,
	LocalEmbedUnloadResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type { EventBus } from "./host-events";
import {
	ALLOWED_LOCAL_EMBED_MODELS,
	attachLocalEmbedEventBus,
	DEFAULT_LOCAL_EMBED_MODEL,
	dimensionForLocalEmbedModel,
	type EmbedTextOptions,
	type HostLocalEmbeddingLike,
	type HostLocalEmbeddingRawStatus,
	type HostRecallVectorEmbedder,
	type HostSkillVectorScorer,
	safeInvoke,
	safeRead,
	sanitizeLocalEmbedError,
	toFiniteFloat32Vector,
	toLocalEmbedStatusSnapshot,
	unavailableLocalEmbedStatus,
} from "./local-embed-status";

export {
	ALLOWED_LOCAL_EMBED_MODELS,
	dimensionForLocalEmbedModel,
	type HostLocalEmbedDiagnostics,
	type HostLocalEmbeddingLike,
	type HostLocalEmbeddingRawStatus,
	type HostRecallVectorEmbedder,
	type HostSkillVectorScorer,
	LOCAL_EMBED_BRIDGE_CHANNEL,
	LOCAL_EMBED_MODEL_DIMENSIONS,
	MEMORY_ACCESS_RECORD_CHANNEL,
	PI_KNOWLEDGE_LOCAL_EMBED_CHANNEL,
	SKILL_VECTOR_SCORER_CHANNEL,
	sanitizeLocalEmbedError,
	toLocalEmbedStatusSnapshot,
	unavailableLocalEmbedStatus,
} from "./local-embed-status";

const DEFAULT_SKILL_EMBED_TIMEOUT_MS = 1_500;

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
		initialModelId?: string,
	) {
		const trimmed = initialModelId?.trim();
		if (trimmed && ALLOWED_LOCAL_EMBED_MODELS.has(trimmed)) this.currentModelId = trimmed;
	}

	private snapshotFrom(
		raw: HostLocalEmbeddingRawStatus,
		svc: HostLocalEmbeddingLike | undefined = this.service,
		fallbackModelId?: string,
	): LocalEmbedStatusSnapshot {
		const normalizedRaw =
			fallbackModelId && !raw.modelId?.trim() ? { ...raw, modelId: fallbackModelId } : raw;
		const diag = safeRead(() => svc?.getDiagnostics?.(), undefined);
		const pid = safeRead(() => svc?.getWorkerPid?.() ?? null, null);
		return toLocalEmbedStatusSnapshot(normalizedRaw, diag, pid);
	}

	private emitProgress(snap: LocalEmbedStatusSnapshot): void {
		if (this.disposed) return;
		for (const cb of this.progressListeners) safeInvoke(() => cb(snap));
	}

	private async resolveActiveModelId(): Promise<string> {
		if (this.currentModelId) return this.currentModelId;
		const svc = this.service;
		if (!svc) return DEFAULT_LOCAL_EMBED_MODEL;
		const probed = (await svc.getLocalEmbeddingStatus().catch(() => undefined))?.modelId?.trim();
		if (probed && svc === this.service) {
			this.currentModelId = probed;
			return probed;
		}
		return DEFAULT_LOCAL_EMBED_MODEL;
	}

	private async prepareInstallTarget(targetModelId: string, requestedModelId: string | undefined) {
		const active = await this.resolveActiveModelId();
		const needSwitch = Boolean(
			requestedModelId && (this.unloaded || !this.service || active !== requestedModelId),
		);
		if (needSwitch) {
			if (!this.createService) {
				return { error: unavailableLocalEmbedStatus("model-switch-unavailable", targetModelId) };
			}
			const candidate = this.createService(requestedModelId);
			return { svc: candidate, candidate };
		}
		if (this.unloaded && this.createService) {
			const candidate = this.createService(this.currentModelId);
			return { svc: candidate, candidate };
		}
		return { svc: this.service, candidate: undefined };
	}

	private async finishInstall(
		snap: LocalEmbedStatusSnapshot,
		candidate: HostLocalEmbeddingLike | undefined,
	): Promise<LocalEmbedStatusSnapshot> {
		if (this.disposed) {
			if (candidate) await candidate.dispose().catch(() => undefined);
			return snap;
		}
		const ok = snap.installed && !snap.downloadError;
		if (candidate) {
			if (!ok) {
				await candidate.dispose().catch(() => undefined);
				return snap;
			}
			const previous = this.service;
			this.service = candidate;
			this.currentModelId = snap.modelId;
			this.unloaded = false;
			if (previous && previous !== candidate) await previous.dispose().catch(() => undefined);
		} else {
			this.unloaded = false;
			if (ok && snap.modelId) this.currentModelId = snap.modelId;
		}
		if (ok) safeInvoke(() => this.saveSelectedModel?.(snap.modelId));
		return snap;
	}

	private async executeInstallOp(
		mode: "install" | "update",
		targetModelId: string,
		requestedModelId: string | undefined,
		needsPrep: boolean,
	): Promise<LocalEmbedStatusSnapshot> {
		let candidate: HostLocalEmbeddingLike | undefined;
		try {
			if (this.inFlightUnload) await this.inFlightUnload.catch(() => undefined);
			if (this.disposed) return unavailableLocalEmbedStatus("disposed", targetModelId);
			let svc = this.service;
			if (needsPrep) {
				const prepared = await this.prepareInstallTarget(targetModelId, requestedModelId);
				if (prepared.error) return prepared.error;
				svc = prepared.svc;
				candidate = prepared.candidate;
			}
			const action =
				mode === "update"
					? (svc?.updateLocalEmbedding ?? svc?.ensureLocalEmbeddingInstalled)
					: svc?.ensureLocalEmbeddingInstalled;
			if (this.disposed || !svc || !action) {
				if (candidate) await candidate.dispose().catch(() => undefined);
				return unavailableLocalEmbedStatus(
					mode === "update" ? "update-unavailable" : "install-unavailable",
					targetModelId,
				);
			}
			this.activeUnsub =
				svc.onProgress?.((raw) => this.emitProgress(this.snapshotFrom(raw, svc, targetModelId))) ?? null;
			const snap = this.snapshotFrom(await action.call(svc), svc, targetModelId);
			return await this.finishInstall(snap, candidate);
		} catch (error) {
			if (candidate && candidate !== this.service) await candidate.dispose().catch(() => undefined);
			const errSnap = this.snapshotFrom(
				{
					installed: false,
					state: "error",
					modelId: targetModelId,
					dimension: dimensionForLocalEmbedModel(targetModelId),
					error: sanitizeLocalEmbedError(error),
				},
				candidate ?? this.service,
				targetModelId,
			);
			this.emitProgress(errSnap);
			return errSnap;
		}
	}

	async getStatusSnapshot(): Promise<LocalEmbedStatusSnapshot> {
		if (this.disposed) return unavailableLocalEmbedStatus("disposed", this.currentModelId);
		if (this.unloaded) return unavailableLocalEmbedStatus("unloaded", this.currentModelId);
		const svc = this.service;
		if (!svc) return unavailableLocalEmbedStatus("service-unavailable", this.currentModelId);
		try {
			const raw = await svc.getLocalEmbeddingStatus();
			const snap = this.snapshotFrom(raw, svc);
			if (svc === this.service && !this.currentModelId && raw.modelId?.trim()) {
				this.currentModelId = snap.modelId;
			}
			return snap;
		} catch (error) {
			return unavailableLocalEmbedStatus(sanitizeLocalEmbedError(error, "status-error"), this.currentModelId);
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
		if (this.disposed)
			return unavailableLocalEmbedStatus("disposed", requestedModelId ?? this.currentModelId);
		const targetModelId = requestedModelId ?? this.currentModelId ?? DEFAULT_LOCAL_EMBED_MODEL;
		const needsPrep = Boolean(this.inFlightUnload || this.unloaded || requestedModelId);
		if (onProgress) this.progressListeners.add(onProgress);
		this.inFlightModelId = targetModelId;
		this.inFlightInstall = this.executeInstallOp(mode, targetModelId, requestedModelId, needsPrep).finally(
			() => {
				const off = this.activeUnsub;
				this.activeUnsub = null;
				this.inFlightInstall = null;
				this.inFlightModelId = null;
				safeInvoke(off);
			},
		);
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
		if (this.disposed || !this.service) {
			const reason = this.disposed ? "disposed" : "service-unavailable";
			return { unloaded: false, status: unavailableLocalEmbedStatus(reason, this.currentModelId) };
		}
		if (this.inFlightInstall) return { unloaded: false, status: await this.getStatusSnapshot() };
		if (!this.inFlightUnload) {
			const svc = this.service;
			this.inFlightUnload = (async () => {
				svc.clearCache?.();
				await svc.dispose();
				this.service = undefined;
				this.unloaded = true;
				if (this.createService && !this.disposed) {
					this.service = this.createService(this.currentModelId);
					this.unloaded = false;
				}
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
		const bridge = this;
		return {
			get dimension() {
				return dimensionForLocalEmbedModel(bridge.currentModelId);
			},
			embedTexts: (t, o) => this.embedWithActive(t, o),
		};
	}

	createSkillVectorScorer(): HostSkillVectorScorer | undefined {
		if (!this.service || this.disposed) return undefined;
		const bridge = this;
		const embedOne = async (text: string, role: "query" | "passage"): Promise<Float32Array | undefined> => {
			const trimmed = text.trim();
			if (!trimmed) return undefined;
			const res = await this.requireActiveService().embedTexts([trimmed], {
				role,
				timeoutMs: DEFAULT_SKILL_EMBED_TIMEOUT_MS,
			});
			const dim =
				typeof res?.dimension === "number" && Number.isInteger(res.dimension) && res.dimension > 0
					? res.dimension
					: dimensionForLocalEmbedModel(res?.model ?? this.currentModelId);
			return toFiniteFloat32Vector(res?.vectors?.[0], dim);
		};
		return {
			get dimension() {
				return dimensionForLocalEmbedModel(bridge.currentModelId);
			},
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
			const dim =
				res.dimension ??
				res.vectors[0]?.length ??
				dimensionForLocalEmbedModel(res.model ?? this.currentModelId);
			return {
				vectors: res.vectors.map((vec) => Float32Array.from(vec)),
				fingerprint: `local:${res.model ?? this.currentModelId ?? DEFAULT_LOCAL_EMBED_MODEL}:${dim}`,
				dimension: dim,
			};
		};
	}

	attachToEventBus(bus: EventBus, options?: Parameters<typeof attachLocalEmbedEventBus>[2]): () => void {
		return attachLocalEmbedEventBus(this, bus, options);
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
	readonly selectedLocalEmbedModel?: string;
}): HostLocalEmbedBridge {
	if (!fastbrain) return new HostLocalEmbedBridge(undefined);
	const existing = bridgesByFastbrain.get(fastbrain);
	if (existing) return existing;
	const bridge = new HostLocalEmbedBridge(
		fastbrain.localEmbedding,
		fastbrain.createLocalEmbedding,
		fastbrain.saveSelectedModel,
		fastbrain.selectedLocalEmbedModel,
	);
	bridgesByFastbrain.set(fastbrain, bridge);
	return bridge;
}

export {
	type HostSleepHygieneLike,
	SleepHygieneIdleScheduler,
	type SleepHygieneIdleSchedulerOptions,
} from "./sleep-hygiene-scheduler";
