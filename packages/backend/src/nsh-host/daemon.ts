import type { Readable, Writable } from "node:stream";
import type { BackendServices } from "../create-backend";
import type {
	PdfPageRenderer,
	PdfPageRenderOutput,
	PdfPageRenderParams,
} from "../extensions/pdf-render-bridge";
import type { ProjectSpaceService } from "../project/project-space";

import { bridgeBackendEvents } from "./events-bridge";
import type { NshRouter } from "./router";
import { NshPipeServer } from "./transport";
import type { DroneEvent, HostCallInvoker, NshHostContext } from "./types";

export interface NshHostDaemonOptions {
	readonly token: string;
	readonly backend: Partial<BackendServices> | ((callHost: HostCallInvoker) => Promise<BackendServices>);
	readonly extensionRoots?: readonly string[];
	readonly projectSpace?: ProjectSpaceService;
	readonly activateVault?: (path: string) => Promise<void>;
	readonly agentDir?: string;
	readonly defaultCwd?: string;
	readonly workspaceRoots?: readonly string[];
	readonly socketPath?: string;
	readonly stdio?: { readonly input: Readable; readonly output: Writable };
	readonly helloTimeoutMs?: number;
	readonly maxFrameBytes?: number;
	readonly onShutdown?: () => void;
}

export interface NshHostDaemon {
	readonly server: NshPipeServer;
	readonly router: () => Promise<NshRouter>;
	readonly callHost: HostCallInvoker;
	emitEvent(event: DroneEvent): void;
	shutdown(): Promise<void>;
}

/**
 * Builds a reverse `host_call` bridge for native PDF page rendering (`os.renderPdfPages`)
 * so `createBackend({ renderPdfPages })` delegates to the Rust `nshm` shell when attached
 * and fails closed when no shell client is connected.
 */
export function createHostPdfRenderer(getCallHost: () => HostCallInvoker | null): PdfPageRenderer {
	return async (params: PdfPageRenderParams): Promise<PdfPageRenderOutput> => {
		const callHost = getCallHost();
		if (!callHost) {
			throw new Error("Native PDF renderer unavailable: no NSH host shell attached");
		}
		const result = await callHost("os.renderPdfPages", [params], params.timeoutMs);
		return result as PdfPageRenderOutput;
	};
}

/**
 * Starts the pure-Node NSH host daemon over either Mode A (parent/child stdio)
 * or Mode B (strict `0600` Unix Domain Socket), wiring `BackendServices` events
 * and all ~40 coarse-grained `DroneClient` RPC methods.
 */
export async function startNshHostDaemon(options: NshHostDaemonOptions): Promise<NshHostDaemon> {
	const emitEvent = (event: DroneEvent) => server.emitEvent(event);
	const callHost: HostCallInvoker = (method, args, timeout) => server.callHost(method, args, timeout);
	let backend = typeof options.backend === "function" ? undefined : options.backend;
	let detach: (() => void) | undefined;
	let loading: Promise<NshRouter> | undefined;
	let shutdownPromise: Promise<void> | undefined;
	async function initialize() {
		const { createNshRouter } = await import("./router");
		backend = typeof options.backend === "function" ? await options.backend(callHost) : options.backend;
		const defaultCwd = options.defaultCwd ?? process.cwd();
		const agentDir = options.agentDir ?? (await import("../session-engine/engine")).getAgentDir();
		const workspaceRoots = new Set([defaultCwd, ...(options.workspaceRoots ?? [])]);
		const messageIds = new Map<string, string>();
		const ctx: NshHostContext = {
			backend,
			extensionRoots: options.extensionRoots,
			activateVault: options.activateVault,
			projectSpace: options.projectSpace,
			agentDir,
			defaultCwd,
			workspaceRoots,
			emitEvent,
			callHost,
			messageIds,
		};
		const routes = createNshRouter(ctx);
		detach = bridgeBackendEvents(backend, emitEvent, messageIds);
		return routes;
	}
	const router = () => (loading ??= initialize());
	const server = new NshPipeServer({
		...options,
		onInvoke: async (method, args) => (await router()).invoke(method, args),
	});
	async function close() {
		await server.close();
		try {
			await loading;
		} finally {
			detach?.();
			await backend?.dispose?.();
			options.onShutdown?.();
		}
	}
	const shutdown = () => (shutdownPromise ??= Promise.resolve().then(close));
	try {
		if (backend) await router();
		if (options.socketPath) await server.listenUnixSocket(options.socketPath);
		else
			server.attachStdio(
				options.stdio?.input ?? process.stdin,
				options.stdio?.output ?? process.stdout,
				() => {
					void shutdown();
				},
			);
	} catch (error) {
		await shutdown();
		throw error;
	}
	return { server, router, callHost, emitEvent, shutdown };
}
