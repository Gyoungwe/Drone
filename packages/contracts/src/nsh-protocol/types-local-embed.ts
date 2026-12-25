export type LocalEmbedRuntimeState = "not-installed" | "installing" | "ready-idle" | "running" | "error";

/**
 * Flat JSON status snapshot for the host-managed 384-dim local embedding worker (`__local__`).
 * Every field is plain JSON-serializable so cross-process NSH RPC and event bridges preserve
 * PM-474 degradation/error reasons and PM-417 timeout/cache diagnostics verbatim.
 */
export interface LocalEmbedStatusSnapshot {
	readonly provider: "local" | "none";
	readonly modelId: string;
	readonly dimension: number;
	readonly installed: boolean;
	readonly downloading: boolean;
	readonly progressPct?: number;
	readonly state?: LocalEmbedRuntimeState;
	readonly degradedToLexical: boolean;
	readonly embeddingUnavailableReason?: string;
	readonly downloadError?: string;
	readonly embedCallCount?: number;
	readonly embedTimeoutCount: number;
	readonly embedTimeoutRate: number;
	readonly cacheHitCount: number;
	readonly inFlightDedupCount: number;
	readonly diskBytes?: number;
	readonly workerPid?: number | null;
}

export interface LocalEmbedUnloadResult {
	readonly unloaded: boolean;
	readonly status: LocalEmbedStatusSnapshot;
}

export type LocalEmbedProgressEvent = {
	readonly type: "local_embed_progress";
	readonly status: LocalEmbedStatusSnapshot;
};

export interface NshLocalEmbedRpcMethods {
	"settings.localEmbedStatus": () => Promise<LocalEmbedStatusSnapshot>;
	"settings.localEmbedInstall": (options?: {
		readonly modelId?: string;
	}) => Promise<LocalEmbedStatusSnapshot>;
	"settings.localEmbedUpdate": (options?: { readonly modelId?: string }) => Promise<LocalEmbedStatusSnapshot>;
	"settings.localEmbedUnload": () => Promise<LocalEmbedUnloadResult>;
}
