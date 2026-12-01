import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { FactsResult, HostFactDeliveryAcknowledgement } from "./p5-inquiry.js";
import type { PluginRuntimeContext, PluginRuntimeSchema } from "./runtime.js";

/** Called only by the host for the current actual SDK event and its already-bound native attachment.
 * Event identity is private transport metadata, never an input-selected message or serialized proof.
 * Host facts use a separate delivery lifecycle; they are not native events.
 */
export interface PluginNativeOperation {
	readonly event: "message_start" | "tool_execution_end";
	readonly inputSchema: PluginRuntimeSchema;
	readonly resultSchema: PluginRuntimeSchema;
	readonly effect: "read" | "write";
	execute(input: unknown, event: unknown, context: PluginRuntimeContext): Promise<unknown>;
}

/** Host-invoked only. Commit projection and cursor together, then acknowledge.
 * The signal is the host's revocation/write fence: recheck it before each fact commit, including within a batch. */
export interface PluginNativeFactOwner {
	cursor(signal: AbortSignal): Promise<string | null>;
	deliver(delivery: FactsResult, signal: AbortSignal): Promise<HostFactDeliveryAcknowledgement>;
}

/** Official Pi registration owned by one real host session, sharing the application's domain owner. */
export interface PluginNativeSession {
	readonly extension: ExtensionFactory;
	/** Unknown tools require write approval. A read declaration cannot obtain a write capability. */
	readonly toolEffects?: Readonly<Record<string, "read" | "write">>;
	/** Explicit user commands use the same per-invocation capability policy; unknown effects require write approval. */
	readonly commandEffects?: Readonly<Record<string, "read" | "write">>;
	/**
	 * Capability ceiling for each hook: session start is read-only; other hooks default to write unless
	 * declared here. A hook event never prompts by itself; the writes, model calls and external sends it
	 * makes are approved by the host capability layer.
	 */
	readonly eventEffects?: Readonly<Record<string, "read" | "write">>;
	/** Same-owner service callbacks for a host-proven native event; ordinary operations cannot invoke these. */
	readonly nativeOperations?: Readonly<Record<string, PluginNativeOperation>>;
	readonly factOwner?: PluginNativeFactOwner;
	/** Projection executes where the plugin's live proof objects were created; JSON is not a proof. */
	readonly projection?: {
		/** Runs once after every official SDK hook and before public delivery or append. */
		finalize?(event: unknown, context: PluginRuntimeContext): unknown | Promise<unknown>;
		/**
		 * Capability ceiling for the finalizer (unknown means write); finalizing never prompts by itself,
		 * the capabilities it calls keep their own approval. Pure projection itself grants no IO.
		 */
		readonly finalizeEffect?: "read" | "write";
		event(event: unknown, signal?: AbortSignal): unknown | Promise<unknown>;
		snapshot(messages: unknown[], persisted: unknown[], signal?: AbortSignal): unknown[] | Promise<unknown[]>;
	};
	dispose(): Promise<void>;
}

/** Import this subpath only in native adapters that also depend on the official Pi SDK. */
export type PluginNativeRuntimeInstance = import("./runtime.js").PluginRuntimeInstance<PluginNativeSession>;
export type PluginNativeRuntimeFactory = import("./runtime.js").PluginRuntimeFactory<PluginNativeSession>;
