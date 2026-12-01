import { AsyncLocalStorage } from "node:async_hooks";
import type { PluginHostEventSource } from "@gyoungwe/plugin-api/host-events";
import type { PluginNativeSession } from "@gyoungwe/plugin-api/native";
import type {
	PluginResourcesLifecycle,
	PluginRuntimeCapabilities,
	PluginRuntimeResource,
	PluginRuntimeSchema,
	PluginRuntimeScope,
} from "@gyoungwe/plugin-api/runtime";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { AskQuestionRoute } from "../session/ask-gate";
import type { P5ApprovalReview } from "./p5-approval-review";
import type { PluginCapabilityApproval } from "./runtime-invocation";

/** Created only around an actual SDK native callback; never accepted from operation or IPC input. */
export interface PluginNativeInvocation {
	readonly kind: "message_start" | "tool_execution_end";
	readonly event: unknown;
	readonly attachment: PluginNativeSession;
}

export interface PluginCapabilityContext {
	readonly nativeInvocation?: PluginNativeInvocation;
	/** Actual surrounding registry operation effect, distinct from the current capability's effect. */
	readonly invocationEffect?: "read" | "write";
	/** host-only; never accepted from plugin JSON. */
	readonly invocationToken?: object;
	/** host-only; never accepted from plugin JSON. */
	readonly onInvocationSettled?: (finalizer: () => void) => void;
	/** Host-measured; never accepted from plugin JSON. */
	readonly envelopeBytes?: number;
	/** Host-only nested service lineage; never accepted from plugin JSON. */
	readonly providerChain?: readonly { readonly source: object; readonly operation: string }[];
	readonly operation?: string;
	readonly questions?: AskQuestionRoute;
	readonly pluginId: string;
	readonly applicationId: string;
	readonly scope: PluginRuntimeScope;
	readonly callerIdentity: object | undefined;
	/** Host-only live SessionRegistry identity; never supplied by plugin JSON. */
	readonly sessionIdentity?: object;
	readonly signal: AbortSignal;
	readonly bootstrap: boolean;
	/** This call only; resource children must receive a fresh port for every subsequent invocation. */
	readonly capabilities: PluginRuntimeCapabilities;
}

export const callWithMeasuredEnvelope = Symbol("callWithMeasuredEnvelope");

export interface HostCapabilityPort extends PluginRuntimeCapabilities {
	[callWithMeasuredEnvelope]?(
		name: string,
		input: unknown,
		signal: AbortSignal,
		envelopeBytes: number,
	): Promise<unknown>;
}

export function hostCapabilityPort(
	invoke: (name: string, input: unknown, signal?: AbortSignal, envelopeBytes?: number) => Promise<unknown>,
): HostCapabilityPort {
	return {
		call: (name, input, signal) => invoke(name, input, signal),
		[callWithMeasuredEnvelope]: invoke,
	};
}

export interface PluginCapabilityHandler {
	readonly inputSchema: PluginRuntimeSchema;
	readonly resultSchema: PluginRuntimeSchema;
	readonly effect: "read" | "write";
	/**
	 * Write approval policy (host task grant design): "own" is the plugin's own bookkeeping and
	 * never prompts; "always" prompts even under an active task grant; absent writes are covered by
	 * the session's current task grant and otherwise prompt. "allowance" prompts like "always" unless
	 * the input names (`allowance`) an unused write allowance the caller holds in the current task grant;
	 * the host consumes it instead of asking. "edit" is a write inside a granted writable root: it does
	 * not prompt while the host auto-approves project edits, otherwise it prompts like "always".
	 * "spend" is a model call: it does not prompt when the user approved the source's background model
	 * spend at install, otherwise it behaves like an absent policy.
	 */
	readonly approval?: PluginCapabilityApproval;
	/** Host-only per-call policy decided from the prepared input; replaces `approval` when present. */
	approvalFor?(input: unknown, context: PluginCapabilityContext): Promise<PluginCapabilityApproval>;
	/** A write whose own host dialog is the user's decision may be requested from a read invocation. */
	readonly readCallable?: true;
	/** Only pre-approved application state reads may run while constructing an owner. */
	readonly bootstrap?: true;
	/** Host-only snapshot used as input to detail, observation and execution after validation. */
	prepare?(input: unknown, context: PluginCapabilityContext): Promise<unknown>;
	approvalDetail?(
		input: unknown,
		facts: Pick<PluginCapabilityContext, "pluginId" | "applicationId" | "scope">,
	): string;
	/**
	 * A host-authored review the user is shown before the write. It carries the
	 * facts of the pending write, never its copy: the desktop renders them with
	 * the approved bilingual table. A handler with a review still supplies its
	 * string detail, which the dialog falls back to.
	 */
	approvalReview?(
		input: unknown,
		facts: Pick<PluginCapabilityContext, "pluginId" | "applicationId" | "scope">,
	): P5ApprovalReview;
	/** Host-only observation of the broker's decision and guarded execution; never plugin JSON. */
	observe?(
		input: unknown,
		context: PluginCapabilityContext,
		invocation: { readonly approved: boolean; execute(): Promise<unknown> },
	): Promise<unknown>;
	execute(input: unknown, context: PluginCapabilityContext): Promise<unknown>;
}
export interface PluginRuntimeCapabilitiesOptions {
	readonly handlers: Readonly<Record<string, PluginCapabilityHandler>>;
	readonly resources: readonly PluginRuntimeResource[];
	readonly hostEvents?: PluginHostEventSource;
	readonly resourcesLifecycle?: PluginResourcesLifecycle;
	/** Drain and close host-owned resources; attempted even if domain disposal fails. */
	dispose?(): Promise<void>;
	/** Release writer leases only after domain, native and resource cleanup all succeeded. */
	finalRelease?(): Promise<void>;
}
/** Host-owned identity only: no filesystem grant is implied by the returned scope. */
const callerScopeHandler: PluginCapabilityHandler = {
	inputSchema: Type.Null(),
	resultSchema: Type.Union([
		Type.Object({ kind: Type.Literal("application") }, { additionalProperties: false }),
		Type.Object(
			{
				kind: Type.Literal("workspace"),
				workspaceId: Type.String(),
				workspaceDirectory: Type.String(),
			},
			{ additionalProperties: false },
		),
		Type.Object(
			{
				kind: Type.Literal("session"),
				workspaceId: Type.String(),
				workspaceDirectory: Type.String(),
				sessionId: Type.String(),
			},
			{ additionalProperties: false },
		),
	]),
	effect: "read",
	bootstrap: true,
	execute: async (_input, context) => ({ ...context.scope }),
};

interface Authority {
	readonly context: Omit<PluginCapabilityContext, "envelopeBytes">;
	readonly effect: "read" | "write";
	readonly authorize: (
		name: string,
		input: unknown,
		effect: "read" | "write",
		detail?: string,
		signal?: AbortSignal,
		approval?: PluginCapabilityHandler["approval"],
		review?: P5ApprovalReview,
	) => Promise<boolean>;
	readonly check: () => void;
	readonly pending: Set<Promise<unknown>>;
	readonly finalizers: Array<() => void>;
	closed: boolean;
}

/** Factory-held ports borrow the current call's authority; retaining a port never retains a caller. */
export class PluginCapabilityBroker {
	private readonly calls = new AsyncLocalStorage<Authority | undefined>();
	readonly port = this.portFor();

	constructor(private readonly options: PluginRuntimeCapabilitiesOptions) {}

	/** Pure projection gets no borrowed factory port, including an ambient parent invocation. */
	withoutCaller<T>(execute: () => Promise<T>): Promise<T> {
		return this.calls.run(undefined, execute);
	}

	async run<T>(
		context: Omit<PluginCapabilityContext, "capabilities" | "envelopeBytes">,
		effect: "read" | "write",
		check: () => void,
		authorize: Authority["authorize"],
		execute: () => Promise<T>,
	): Promise<T> {
		const authority: Authority = {
			context: {
				...context,
				invocationToken: {},
				onInvocationSettled: (finalizer) => authority.finalizers.push(finalizer),
				invocationEffect: effect,
				capabilities: this.portFor(() => authority),
			},
			effect,
			check,
			authorize,
			pending: new Set(),
			finalizers: [],
			closed: false,
		};
		const [execution] = await Promise.allSettled([this.calls.run(authority, execute)]);
		authority.closed = true;
		// Calls still pending at outer completion are drained and their failures join this receipt.
		// Settled errors remain on their own promises: plugins must await calls and may recover explicitly.
		// Promise/IPC transport cannot infer whether the plugin observed every earlier rejection.
		const pending = await Promise.allSettled([...authority.pending]);
		const failures = [execution, ...pending].filter((result) => result.status === "rejected");
		for (const finalizer of authority.finalizers.reverse()) {
			try {
				finalizer();
			} catch (reason) {
				failures.push({ status: "rejected", reason });
			}
		}
		if (failures.length === 1) throw failures[0]?.reason;
		if (failures.length > 1)
			throw new AggregateError(
				failures.map((result) => result.reason),
				"Plugin operation and capability cleanup failed",
			);
		if (execution.status === "rejected") throw execution.reason;
		return execution.value;
	}

	private portFor(boundCaller?: () => Authority): HostCapabilityPort {
		return hostCapabilityPort((name, input, signal, envelopeBytes) => {
			const authority = boundCaller ? boundCaller() : this.calls.getStore();
			if (!authority || (!boundCaller && authority.closed)) {
				return Promise.reject(new Error("Plugin capability has no live caller"));
			}
			return this.trackedCall(authority, name, input, signal, envelopeBytes);
		});
	}

	private trackedCall(
		authority: Authority,
		name: string,
		input: unknown,
		signal?: AbortSignal,
		envelopeBytes?: number,
	): Promise<unknown> {
		let current = authority;
		if (signal) {
			current = {
				...authority,
				context: {
					...authority.context,
					signal: AbortSignal.any([authority.context.signal, signal]),
					capabilities: this.portFor(() => current),
				},
				check: () => {
					if (authority.closed) throw new Error("Plugin capability caller completed");
					authority.check();
				},
			};
		}
		const pending = this.call(current, name, input, envelopeBytes);
		authority.pending.add(pending);
		void pending.then(
			() => authority.pending.delete(pending),
			() => authority.pending.delete(pending),
		);
		return pending;
	}

	private async call(
		authority: Authority,
		name: string,
		input: unknown,
		envelopeBytes?: number,
	): Promise<unknown> {
		const context = envelopeBytes === undefined ? authority.context : { ...authority.context, envelopeBytes };
		const check = () => {
			if (authority.closed) throw new Error("Plugin capability caller completed");
			context.signal.throwIfAborted();
			authority.check();
		};
		check();
		const handler =
			name === "caller.scope"
				? callerScopeHandler
				: Object.hasOwn(this.options.handlers, name)
					? this.options.handlers[name]
					: undefined;
		if (!handler) throw new Error(`Plugin capability is not registered: ${name}`);
		if (!Check(handler.inputSchema, input)) throw new Error(`Invalid plugin capability input: ${name}`);
		if (handler.effect === "write" && authority.effect !== "write" && !handler.readCallable)
			throw new Error(`Read-only plugin invocation cannot use write capability: ${name}`);
		if (context.bootstrap) {
			if (!handler.bootstrap || handler.effect !== "read")
				throw new Error(`Plugin capability is unavailable during bootstrap: ${name}`);
		}
		const prepared = handler.prepare ? await handler.prepare(input, context) : input;
		if (handler.prepare) check();
		const { pluginId, applicationId, scope } = context;
		const review = handler.approvalReview?.(prepared, { pluginId, applicationId, scope });
		const approval = handler.approvalFor ? await handler.approvalFor(prepared, context) : handler.approval;
		if (handler.approvalFor) check();
		const approved =
			context.bootstrap ||
			(await authority.authorize(
				name,
				input,
				handler.effect,
				handler.approvalDetail?.(prepared, { pluginId, applicationId, scope }),
				context.signal,
				approval,
				review,
			));
		const execute = async () => {
			if (!approved) throw new Error(`Plugin capability denied: ${name}`);
			check();
			const result = await this.calls.run(authority, () => handler.execute(prepared, context));
			check();
			if (!Check(handler.resultSchema, result)) throw new Error(`Invalid plugin capability result: ${name}`);
			return result;
		};
		if (handler.observe) return handler.observe(prepared, context, { approved, execute });
		return execute();
	}
}

export type PluginRuntimeCapabilitiesProvider = (activation: {
	pluginId: string;
	applicationId: string;
	signal: AbortSignal;
	events: { changed(): void };
}) => PluginRuntimeCapabilitiesOptions | Promise<PluginRuntimeCapabilitiesOptions>;
