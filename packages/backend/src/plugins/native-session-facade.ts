import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PluginNativeSession } from "@gyoungwe/plugin-api/native";
import type { PluginRuntimeContext } from "@gyoungwe/plugin-api/runtime";
import { onPluginEvent } from "./native-events";
import {
	createP5OwnerFacade,
	type HostNativeFactOwner,
	type HostNativeSession,
	type P5CommittedProjection,
} from "./p5-owner-facade";
import type { PluginRuntimeCaller, PluginRuntimeCallerResolver, RegistryOperation } from "./runtime";
import {
	hostCapabilityPort,
	type PluginNativeInvocation,
	type PluginRuntimeCapabilitiesOptions,
} from "./runtime-capabilities";

/** Host-only facade; only the registry can borrow a real caller for the source projector. */
export interface ManagedNativeSession extends PluginNativeSession {
	readonly hostFactOwner?: P5CommittedProjection;
	retainFactOwner?(release: () => Promise<void>): void;
	readonly hostProjection?: {
		finalize?(event: unknown, signal: AbortSignal): Promise<unknown>;
		event(event: unknown, signal?: AbortSignal): Promise<unknown>;
		snapshot(messages: unknown[], persisted: unknown[], signal?: AbortSignal): Promise<unknown[]>;
	};
}

interface NativeSessionFacadeOptions {
	native: HostNativeSession;
	lifetime: AbortController;
	capabilityHandlers?: PluginRuntimeCapabilitiesOptions["handlers"];
	call: (
		resolveCaller: PluginRuntimeCallerResolver,
		name: string,
		input: unknown,
		callerSignal?: AbortSignal,
		operationOverride?: RegistryOperation,
		withoutCapabilities?: boolean,
		effectCeiling?: "read" | "write",
		nativeInvocation?: PluginNativeInvocation,
	) => Promise<unknown>;
	resolveCaller: (context: ExtensionContext) => PluginRuntimeCaller | undefined;
	resolveProjectionCaller?: PluginRuntimeCallerResolver;
}

type NativeSignal = (signal?: AbortSignal) => AbortSignal;

const factOwnerEffects = new Map<string, RegistryOperation["effect"]>([
	["caller.scope", "read"],
	["roots.describe", "read"],
	["state.readJson", "read"],
	["state.readBinary", "read"],
	["state.reserve", "write"],
	["state.writeJson", "write"],
	["state.writeBinary", "write"],
]);

function allowsFactCapability(
	name: string,
	phaseEffect: RegistryOperation["effect"],
	handlers: NativeSessionFacadeOptions["capabilityHandlers"],
): boolean {
	const allowedEffect = factOwnerEffects.get(name);
	if (!allowedEffect || (phaseEffect === "read" && allowedEffect === "write")) return false;
	if (name === "caller.scope") return true;
	if (!handlers || !Object.hasOwn(handlers, name)) return false;
	const handler = handlers[name];
	return handler?.effect === allowedEffect && (handler.effect === "read" || handler.approval === "own");
}

export function createNativeSessionFacade(options: NativeSessionFacadeOptions): ManagedNativeSession {
	const { native, lifetime } = options;
	const nativeSignal = (signal?: AbortSignal) =>
		AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
	const { finalize, projected } = adaptNativeProjection(options);
	const managed: ManagedNativeSession & { factOwner: undefined } = {
		...native,
		nativeOperations: undefined,
		factOwner: undefined,
		retainFactOwner: undefined,
		...(native.factOwner ? manageFactOwner(options, native.factOwner) : {}),
		projection: projected,
		// Do not pass through a similarly named property from untyped source exports.
		hostProjection: projected
			? { ...(finalize ? { finalize } : {}), event: projected.event, snapshot: projected.snapshot }
			: undefined,
		extension: (pi) => adaptNativeExtension(pi, options, nativeSignal),
	};
	return managed;
}

function factOwnerContext(
	resolveCaller: PluginRuntimeCallerResolver,
	{ call, capabilityHandlers }: NativeSessionFacadeOptions,
	phaseEffect: RegistryOperation["effect"],
): PluginRuntimeContext {
	const caller = resolveCaller();
	if (caller?.scope.kind !== "session") throw new Error("Native fact owner session is no longer available");
	const resolveSameCaller = () => {
		const current = resolveCaller();
		return current?.identity === caller.identity && current.sessionIdentity === caller.sessionIdentity
			? current
			: undefined;
	};
	return {
		scope: caller.scope,
		signal: caller.signal,
		capabilities: hostCapabilityPort(async (name, input, signal) => {
			if (!allowsFactCapability(name, phaseEffect, capabilityHandlers)) {
				throw new Error(`Plugin capability is unavailable during fact delivery: ${name}`);
			}
			caller.signal.throwIfAborted();
			return call(resolveSameCaller, `capability:${name}`, input, signal, {
				inputSchema: {},
				resultSchema: {},
				effect: phaseEffect,
				...(phaseEffect === "write" ? { approval: "own" } : {}),
				execute: (value, context) => context.capabilities.call(name, value),
			});
		}),
	};
}

function manageFactOwner(options: NativeSessionFacadeOptions, owner: HostNativeFactOwner) {
	const { native, lifetime, resolveProjectionCaller } = options;
	const scopedOwner: P5CommittedProjection = resolveProjectionCaller
		? {
				cursor: () => owner.cursor(factOwnerContext(resolveProjectionCaller, options, "read")),
				deliver: (delivery) =>
					owner.deliver(delivery, factOwnerContext(resolveProjectionCaller, options, "write")),
			}
		: owner;
	const releases: (() => Promise<void>)[] = [];
	const disposeNative = native.dispose.bind(native);
	let closing: Promise<void> | undefined;
	const dispose = () =>
		(closing ??= Promise.resolve().then(async () => {
			const released = await Promise.allSettled(releases.map(async (release) => release()));
			const failures: unknown[] = [];
			for (const result of released) if (result.status === "rejected") failures.push(result.reason);
			try {
				await disposeNative();
			} catch (error) {
				failures.push(error);
			}
			if (failures.length) throw new AggregateError(failures, "Native fact owner disposal failed");
		}));
	// Registry teardown retains the original host record, not the returned facade.
	native.dispose = dispose;
	return {
		hostFactOwner: createP5OwnerFacade(scopedOwner, lifetime.signal),
		retainFactOwner: (release: () => Promise<void>) => {
			releases.push(release);
		},
		dispose,
	};
}

function adaptNativeProjection({ native, call, resolveProjectionCaller }: NativeSessionFacadeOptions) {
	const projection = native.projection;
	const finalizer = projection?.finalize?.bind(projection);
	const projectionCaller = () => resolveProjectionCaller?.();
	const finalize = finalizer
		? (event: unknown, signal: AbortSignal) =>
				call(projectionCaller, "native:projection:finalize", event, signal, {
					inputSchema: {},
					resultSchema: {},
					effect: projection?.finalizeEffect ?? "write",
					// Finalizing never prompts by itself; the capabilities it calls keep their own approval.
					approval: "own",
					execute: async (_input, call) => finalizer(event, call),
				})
		: undefined;
	const projected = projection
		? {
				...projection,
				...(finalize
					? {
							finalize: (event: unknown, context: PluginRuntimeContext) => finalize(event, context.signal),
						}
					: {}),
				event: (event: unknown, signal?: AbortSignal) =>
					call(
						projectionCaller,
						"native:projection:event",
						event,
						signal,
						{
							inputSchema: {},
							resultSchema: {},
							effect: "read",
							execute: async (_input, call) => projection.event(event, call.signal),
						},
						true,
					),
				snapshot: (messages: unknown[], persisted: unknown[], signal?: AbortSignal) =>
					call(
						projectionCaller,
						"native:projection:snapshot",
						{ messages, persisted },
						signal,
						{
							inputSchema: {},
							resultSchema: { type: "array" },
							effect: "read",
							execute: async (_input, call) => projection.snapshot(messages, persisted, call.signal),
						},
						true,
					) as Promise<unknown[]>,
			}
		: undefined;
	return { finalize, projected };
}

function adaptNativeRegistrations(
	adapted: ExtensionAPI,
	pi: ExtensionAPI,
	{ native, call, resolveCaller }: NativeSessionFacadeOptions,
	nativeSignal: NativeSignal,
) {
	adapted.registerTool = ((tool: ToolDefinition) =>
		pi.registerTool({
			...tool,
			// The official SDK exposes this per-session declaration to task planning.
			// Capability authorization still uses the operation/port effects below.
			annotations: { ...tool.annotations, readOnlyHint: native.toolEffects?.[tool.name] === "read" },
			execute: (id, input, signal, update, context) =>
				call(() => resolveCaller(context), `native:tool:${tool.name}`, input, nativeSignal(signal), {
					inputSchema: tool.parameters,
					resultSchema: {},
					effect: native.toolEffects?.[tool.name] ?? "write",
					execute: (_input, call) => tool.execute(id, input, call.signal, update, context),
				}) as ReturnType<ToolDefinition["execute"]>,
		})) as ExtensionAPI["registerTool"];
	adapted.registerCommand = (name, command) =>
		pi.registerCommand(name, {
			...command,
			handler: async (args, context) => {
				await call(
					() => resolveCaller(context),
					`native:command:${name}`,
					args,
					nativeSignal(context.signal),
					{
						inputSchema: { type: "string" },
						resultSchema: { type: "null" },
						effect: native.commandEffects?.[name] ?? "write",
						execute: async (_input, call) => {
							const scopedContext = new Proxy(context, {
								get(target, property, receiver) {
									call.signal.throwIfAborted();
									return property === "signal" ? call.signal : Reflect.get(target, property, receiver);
								},
							});
							await command.handler(args, scopedContext);
							return null;
						},
					},
				);
			},
		});
}

function adaptNativeExtension(
	pi: ExtensionAPI,
	options: NativeSessionFacadeOptions,
	nativeSignal: NativeSignal,
) {
	const { native, call, resolveCaller } = options;
	const adapted = {} as ExtensionAPI;
	adaptNativeRegistrations(adapted, pi, options, nativeSignal);
	adapted.on = ((name: string, handler: (event: unknown, context: ExtensionContext) => unknown) =>
		onPluginEvent(pi, name, async (event, context) => {
			// Shutdown releases the attachment with no new caller authority or capability grant.
			if (name === "session_shutdown") return handler(event, context);
			return call(
				() => resolveCaller(context),
				`native:event:${name}`,
				event,
				nativeSignal(context.signal),
				{
					inputSchema: {},
					resultSchema: {},
					effect: native.eventEffects?.[name] ?? (name === "session_start" ? "read" : "write"),
					// A hook event is not an action: it never prompts. Writes, model spend and external sends
					// it makes go through capabilities, which keep their own approval.
					approval: "own",
					execute: async (_input, call) =>
						handler(
							event,
							new Proxy(context, {
								get(target, property, receiver) {
									call.signal.throwIfAborted();
									return property === "signal" ? call.signal : Reflect.get(target, property, receiver);
								},
							}),
						),
				},
				false,
				undefined,
				name === "message_start" || name === "tool_execution_end"
					? { kind: name, event, attachment: native }
					: undefined,
			);
		})) as ExtensionAPI["on"];
	return native.extension(
		new Proxy(adapted, {
			get: (target, name) => {
				if (name === "registerTool" || name === "registerCommand" || name === "on") return target[name];
				throw new Error(`Unsupported native Pi API: ${String(name)}`);
			},
		}),
	);
}
