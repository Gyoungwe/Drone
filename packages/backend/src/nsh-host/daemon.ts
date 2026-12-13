import type { Readable, Writable } from "node:stream";
import type { BackendServices } from "../create-backend";
import type { PdfPageRenderer } from "../extensions/pdf-render-bridge";
import type { ProjectSpaceService } from "../project/project-space";

import { bridgeBackendEvents } from "./events-bridge";
import { createSessionTelemetryCollector } from "./handlers/session-telemetry";
import { assertHostIntegrity } from "./hardening";
import type { NshRouter } from "./router";
import { NshPipeServer } from "./transport";
import type { DroneEvent, HostCallInvoker, NshHostContext } from "./types";

export interface NshHostDaemonOptions {
	readonly backend: Partial<BackendServices> | ((callHost: HostCallInvoker) => Promise<BackendServices>);
	readonly extensionRoots?: readonly string[];
	readonly projectSpace?: ProjectSpaceService;
	readonly activateVault?: (path: string) => Promise<void>;
	readonly agentDir?: string;
	readonly defaultCwd?: string;
	readonly workspaceRoots?: readonly string[];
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
	return async (params) => {
		const callHost = getCallHost();
		if (!callHost) {
			throw new Error("Native PDF renderer unavailable: no NSH host shell attached");
		}
		const { renderStagedPdf } = await import("./pdf");
		return renderStagedPdf(callHost, params);
	};
}

/**
 * Starts the pure-Node NSH host daemon over parent/child stdio, wiring `BackendServices` events
 * and all ~40 coarse-grained `DroneClient` RPC methods.
 */
export async function startNshHostDaemon(options: NshHostDaemonOptions): Promise<NshHostDaemon> {
	// Embedded callers with their own streams do not launch the stdio CLI.
	if (!options.stdio || options.stdio.input === process.stdin) assertHostIntegrity();
	const emitEvent = (event: DroneEvent) => server.emitEvent(event);
	const callHost: HostCallInvoker = (method, args, timeout) => server.callHost(method, args, timeout);
	let backend = typeof options.backend === "function" ? undefined : options.backend;
	let detach: (() => void) | undefined;
	const cleanup = new Set<() => void>();
	let loading: Promise<NshRouter> | undefined;
	let shutdownPromise: Promise<void> | undefined;
	async function initialize() {
		const { createNshRouter } = await import("./router");
		backend = typeof options.backend === "function" ? await options.backend(callHost) : options.backend;
		const defaultCwd = options.defaultCwd ?? process.cwd();
		const agentDir = options.agentDir ?? (await import("../session-engine/engine")).getAgentDir();
		const workspaceRoots = new Set([defaultCwd, ...(options.workspaceRoots ?? [])]);
		const messageIds = new Map<string, string>();
		const telemetry = createSessionTelemetryCollector(agentDir);
		const ctx: NshHostContext = {
			onClose: (callback) => cleanup.add(callback),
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
			telemetry,
		};
		const routes = createNshRouter(ctx);
		if (ctx.activateVault) {
			const { restoreVault } = await import("./handlers/knowledge");
			await restoreVault(ctx).catch(() => undefined);
		}
		const detachTelemetry = telemetry.attach(backend);
		cleanup.add(() => {
			detachTelemetry();
			telemetry.dispose();
		});
		detach = bridgeBackendEvents(backend, emitEvent, messageIds);
		return routes;
	}
	const router = () => (loading ??= initialize());
	const server = new NshPipeServer({
		...options,
		onInvoke: async (method, args) => (await router()).invoke(method, args),
	});
	async function close() {
		for (const callback of cleanup) callback();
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
		server.attachStdio(options.stdio?.input ?? process.stdin, options.stdio?.output ?? process.stdout, () => {
			void shutdown();
		});
	} catch (error) {
		await shutdown();
		throw error;
	}
	return { server, router, callHost, emitEvent, shutdown };
}
