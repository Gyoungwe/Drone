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
	signal(extra?: AbortSignal): AbortSignal {
		if (this.current.signal.aborted) this.current = new AbortController();
		return extra ? AbortSignal.any([this.current.signal, extra]) : this.current.signal;
	}
	abortAll(reason = "Session aborted"): void {
		const prev = this.current;
		this.current = new AbortController();
		if (!prev.signal.aborted) prev.abort(new Error(reason));
	}
}
type Sub = { readonly ownerKey: string; readonly mcpCommand?: (a: string, c: ExtensionContext) => unknown };
type State<T extends Sub> = {
	readonly scopeId: string;
	readonly subInstances: T[];
	readonly lazyPending: Map<string, McpServerEntry>;
	readonly inFlightActivations: Map<string, Promise<void>>;
	readonly resources: { unregisterOwner(key: string): void };
};
const noop = () => undefined;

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
	const rollback = () => {
		if (rolledBack) return;
		rolledBack = true;
		const idx = state.subInstances.indexOf(instance);
		if (idx >= 0) state.subInstances.splice(idx, 1);
		state.resources.unregisterOwner(instance.ownerKey);
		for (const e of toStart) {
			state.lazyPending.set(e.name, e);
			state.inFlightActivations.delete(e.name);
			void pool.disposeServer(e.name, state.scopeId).catch(noop);
		}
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
			for (const e of toStart) state.inFlightActivations.delete(e.name);
		}
	})();
	void task.catch(noop);
	return raceWithAbort(task, signal, rollback);
}
