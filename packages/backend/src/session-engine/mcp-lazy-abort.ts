import type { HostMcpTransportPool } from "./mcp-transport-pool";
import type { ExtensionContext, McpServerEntry } from "./sdk";

export function createLazyAbortError(signal?: AbortSignal): Error {
	const r = signal?.reason;
	if (r instanceof Error) return r;
	return Object.assign(new Error(typeof r === "string" && r ? r : "Aborted"), { name: "AbortError" });
}
export const isLazyAbortError = (err: unknown): boolean => err instanceof Error && err.name === "AbortError";

export async function raceWithAbort<T>(p: Promise<T>, signal?: AbortSignal, onAbort?: () => void) {
	if (!signal) return p;
	if (signal.aborted) {
		onAbort?.();
		throw createLazyAbortError(signal);
	}
	let handler: (() => void) | undefined;
	const aborted = new Promise<never>((_r, reject) => {
		handler = () => {
			onAbort?.();
			reject(createLazyAbortError(signal));
		};
		signal.addEventListener("abort", handler, { once: true });
	});
	try {
		return await Promise.race([p, aborted]);
	} finally {
		if (handler) signal.removeEventListener("abort", handler);
	}
}
export class LazyAbortScope {
	private current = new AbortController();
	private disposed = false;
	signal(extra?: AbortSignal): AbortSignal {
		if (!this.disposed && this.current.signal.aborted) this.current = new AbortController();
		return extra ? AbortSignal.any([this.current.signal, extra]) : this.current.signal;
	}
	abortAll(reason = "Session aborted", shutdown = false): void {
		if (shutdown) this.disposed = true;
		const prev = this.current;
		if (!this.disposed) this.current = new AbortController();
		if (!prev.signal.aborted) prev.abort(new Error(reason));
	}
	isDisposed(): boolean {
		return this.disposed;
	}
}
type Sub = {
	readonly ownerKey: string;
	readonly shutdownHandlers: readonly ((ev: unknown, ctx: ExtensionContext) => unknown)[];
	readonly mcpCommand?: (a: string, c: ExtensionContext) => unknown;
};
type State<T extends Sub> = {
	readonly scopeId: string;
	readonly subInstances: T[];
	readonly lazyPending: Map<string, McpServerEntry>;
	readonly inFlightActivations: Map<string, Promise<void>>;
	readonly resources: { unregisterOwner(key: string): void };
	readonly aborts: LazyAbortScope;
};
const noop = () => undefined;

function disposeSubResources<T extends Sub>(
	state: State<T>,
	instance: T,
	toStart: readonly McpServerEntry[],
	pool: HostMcpTransportPool,
): void {
	for (const h of instance.shutdownHandlers)
		void Promise.resolve()
			.then(() => h({}, {} as ExtensionContext))
			.catch(noop);
	for (const e of toStart) void pool.disposeServer(e.name, state.scopeId).catch(noop);
}

/** Runs mounted sub-instance startup under `signal`, rolling back and force-disposing on error or abort. */
export function runAbortableSubStart<T extends Sub>(
	state: State<T>,
	instance: T,
	startHandlers: readonly ((ev: unknown, ctx: ExtensionContext) => unknown)[],
	toStart: readonly McpServerEntry[],
	ctx: ExtensionContext,
	pool: HostMcpTransportPool,
	signal: AbortSignal,
): Promise<void> {
	let rolledBack = false;
	let activationPromise: Promise<void> | undefined;
	const clearOwnedInFlight = () => {
		for (const e of toStart) {
			if (!activationPromise || state.inFlightActivations.get(e.name) === activationPromise) {
				state.inFlightActivations.delete(e.name);
			}
		}
	};
	const rollback = () => {
		if (rolledBack) return;
		rolledBack = true;
		const idx = state.subInstances.indexOf(instance);
		if (idx >= 0) state.subInstances.splice(idx, 1);
		state.resources.unregisterOwner(instance.ownerKey);
		clearOwnedInFlight();
		if (!state.aborts.isDisposed()) {
			for (const e of toStart) state.lazyPending.set(e.name, e);
		}
		disposeSubResources(state, instance, toStart, pool);
	};
	const task = (async () => {
		try {
			for (const h of startHandlers) {
				if (signal.aborted) throw createLazyAbortError(signal);
				await h({}, ctx);
			}
			if (signal.aborted) throw createLazyAbortError(signal);
			if (instance.mcpCommand)
				await instance.mcpCommand("", { ...ctx, ui: { ...ctx.ui, notify: noop, setStatus: noop } });
		} catch (err) {
			rollback();
			throw err;
		} finally {
			clearOwnedInFlight();
			if (rolledBack) disposeSubResources(state, instance, toStart, pool);
		}
	})();
	void task.catch(noop);
	activationPromise = raceWithAbort(task, signal, rollback);
	return activationPromise;
}
