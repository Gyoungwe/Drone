/** Explicit runtime contracts used while migrating legacy global bridges. */
export interface KeyedLocks {
	acquire(key: string): Promise<() => void>;
	run<T>(key: string, task: () => T | Promise<T>): Promise<T>;
	dispose(): Promise<void>;
}
export interface Logger {
	debug?(message: string, context?: unknown): void;
	info?(message: string, context?: unknown): void;
	warn?(message: string, context?: unknown): void;
	error?(message: string, context?: unknown): void;
}
export interface KnowledgeRuntime {
	/** Host-owned publication registration operation used by child sessions. */
	registerAnswerPublication?: (
		pi: unknown,
		options: { getCurrent: () => unknown; evidenceOnly: boolean },
	) => { begin(required: boolean): unknown };
	publication?: KnowledgePublicationBridge;
	binding?: KnowledgeBindingBridge;
	workerPool?: unknown;
	semanticLock?: unknown;
	wikiReview?: unknown;
	topicMemory?: unknown;
	ui?: UiBridge;
	specialists?: unknown;
}
export interface TaskRuntime {
	workbench?: unknown;
	acceptance?: AcceptanceVerifiersBridge;
	consent?: unknown;
}
/** Host-owned compute service slot. The shared layer only knows the boundary;
 * concrete SSH/runner implementations stay in @drone/compute/backend. */
export interface ComputeRuntime {
	service?: unknown;
	scheduler?: unknown;
	transport?: unknown;
	[key: string]: unknown;
}
export interface ToolManifestRegistry {
	tools: Map<string, unknown>;
	families?: Map<string, unknown>;
	register?(name: string, definition: unknown): void;
}
export interface KnowledgePublicationBridge {
	projectEvent?: (event: unknown) => unknown;
	projectSnapshot?: (messages: unknown[], persisted: unknown[]) => unknown[];
}
export interface KnowledgeBindingBridge {
	get?(): unknown;
	current?: unknown;
}
export interface AcceptanceVerifiersBridge {
	verifiers?: Map<string, unknown>;
	register?(name: string, verifier: unknown): void;
}
export interface UiBridge {
	plugins?: Map<string, unknown>;
	[key: string]: unknown;
}

/** A resource allocated inside a host-owned runtime slot. */
export interface RuntimeDisposable {
	dispose?(): Promise<void> | void;
	close?(): Promise<void> | void;
}

/** Instance-scoped event transport for host/plugin lifecycle notifications. */
export interface RuntimeEventBus {
	on<T = unknown>(event: string, handler: (payload: T) => void): () => void;
	emit<T = unknown>(event: string, payload: T): void;
	clear(): void;
}

export interface DroneRuntime {
	knowledge: KnowledgeRuntime;
	tasks: TaskRuntime;
	compute?: ComputeRuntime;
	events: RuntimeEventBus;
	tools: ToolManifestRegistry;
	scheduler: KeyedLocks;
	log: Logger;
	/** Optional slot lifecycle hook used by runtime-backed legacy adapters. */
	registerDisposable?(resource: RuntimeDisposable): () => void;
	dispose(): Promise<void>;
}
