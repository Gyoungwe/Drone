import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { BackendServices } from "../create-backend";
import { reclaimDeadKnowledgeLeases } from "../extensions/knowledge-reader";
import type { PdfPageRenderer } from "../extensions/pdf-render-bridge";
import { PROJECT_ROSTER_FILE } from "../project/project-roster";
import type { ProjectSpaceService } from "../project/project-space";
import { droneDir } from "../storage/drone-dir";

import { bridgeBackendEvents } from "./events-bridge";
import { syncMobileGatewayOnBoot } from "./handlers/mobile-link-handler";
import { createResearchPlansWatcher } from "./handlers/research-plans-watcher";
import { createSessionTelemetryCollector } from "./handlers/session-telemetry";
import { isProtectedPath } from "./handlers/settings-guards";
import { assertHostIntegrity, sanitizeErrorMessage } from "./hardening";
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
	/** Optional non-blocking idle prewarm (defaults to true for stdio CLI daemon, false for embedded test streams). */
	readonly prewarm?: boolean;
	/** Optional realtime watcher for `<agentDir>/pi-bots/` ledger updates (defaults to true). */
	readonly watchResearchPlans?: boolean;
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

const DARWIN_ROOT_LINKS = new Set(["/var", "/tmp", "/etc"]);
const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasSymlinkAncestorSync(rawPath: string): boolean {
	let cur = resolve(rawPath);
	for (;;) {
		const parent = dirname(cur);
		if (parent === cur) return false;
		if (!(process.platform === "darwin" && DARWIN_ROOT_LINKS.has(cur))) {
			const info = lstatSync(cur, { throwIfNoEntry: false });
			if (info?.isSymbolicLink()) return true;
		}
		cur = parent;
	}
}

function addSafeDirectoryRoot(roots: Set<string>, rawPath: unknown): void {
	if (typeof rawPath !== "string") return;
	const trimmed = rawPath.trim();
	if (!trimmed || trimmed.includes("\0") || !isAbsolute(trimmed)) return;
	if (hasSymlinkAncestorSync(trimmed)) return;
	const info = lstatSync(trimmed, { throwIfNoEntry: false });
	if (!info || info.isSymbolicLink() || !info.isDirectory()) return;
	try {
		const real = realpathSync(trimmed);
		if (isProtectedPath(real)) return;
		roots.add(real);
	} catch {
		// Ignore unreadable directory roots during startup discovery.
	}
}

function readJsonFileBounded(filePath: string): unknown {
	const info = lstatSync(filePath, { throwIfNoEntry: false });
	if (!info || info.isSymbolicLink() || !info.isFile() || info.size > 1024 * 1024) return null;
	try {
		return JSON.parse(readFileSync(filePath, "utf8"), (key, value) =>
			UNSAFE_JSON_KEYS.has(key) ? undefined : value,
		) as unknown;
	} catch {
		return null;
	}
}

function collectPersistedWorkspaceRoots(agentDir: string): string[] {
	const roots = new Set<string>();
	addSafeDirectoryRoot(roots, homedir());
	const privDir = droneDir(agentDir);
	const privInfo = lstatSync(privDir, { throwIfNoEntry: false });
	if (!privInfo || privInfo.isSymbolicLink() || !privInfo.isDirectory()) return [...roots];
	const roster = readJsonFileBounded(join(privDir, PROJECT_ROSTER_FILE)) as {
		v?: unknown;
		projects?: unknown;
	} | null;
	if (roster?.v === 1 && Array.isArray(roster.projects)) {
		for (const item of roster.projects) addSafeDirectoryRoot(roots, item);
	}
	const nshDir = join(privDir, "nsh");
	const nshInfo = lstatSync(nshDir, { throwIfNoEntry: false });
	if (!nshInfo || nshInfo.isSymbolicLink() || !nshInfo.isDirectory()) return [...roots];
	const savedProjects = readJsonFileBounded(join(nshDir, "projects.json"));
	if (Array.isArray(savedProjects)) {
		for (const row of savedProjects) {
			if (row && typeof row === "object" && !Array.isArray(row) && Object.hasOwn(row, "cwd")) {
				addSafeDirectoryRoot(roots, (row as { cwd?: unknown }).cwd);
			}
		}
	}
	let entries: string[];
	try {
		entries = readdirSync(nshDir);
	} catch {
		return [...roots];
	}
	for (const name of entries) {
		if (!name.startsWith("vaults-") || !name.endsWith(".json")) continue;
		const rows = readJsonFileBounded(join(nshDir, name));
		if (!Array.isArray(rows)) continue;
		for (const row of rows) {
			if (row && typeof row === "object" && !Array.isArray(row) && Object.hasOwn(row, "path")) {
				addSafeDirectoryRoot(roots, (row as { path?: unknown }).path);
			}
		}
	}
	return [...roots];
}

function attachDaemonBackgroundTasks(
	options: NshHostDaemonOptions,
	agentDir: string,
	defaultCwd: string,
	backend: Partial<BackendServices>,
	emitEvent: (event: DroneEvent) => void,
	cleanup: Set<() => void>,
	isClosed: () => boolean,
): void {
	if (options.watchResearchPlans !== false && !isClosed()) {
		const plansWatcher = createResearchPlansWatcher({ agentDir, emitEvent });
		plansWatcher.start();
		cleanup.add(() => plansWatcher.stop());
	}
	const shouldPrewarm = options.prewarm ?? (!options.stdio || options.stdio.input === process.stdin);
	if (shouldPrewarm && !isClosed()) {
		const timer = setTimeout(() => {
			if (isClosed()) return;
			void Promise.allSettled([
				Promise.resolve().then(() => backend.settings?.listProviders?.({ forceNetwork: false })),
				Promise.resolve().then(() => backend.sessions?.listAllSessions?.()),
				Promise.resolve().then(() => backend.sessions?.listSlashCommandsForCwd?.(defaultCwd)),
			]);
		}, 500);
		timer.unref?.();
		cleanup.add(() => clearTimeout(timer));
	}
}

async function initializeDaemon(
	options: NshHostDaemonOptions,
	callHost: HostCallInvoker,
	emitEvent: (event: DroneEvent) => void,
	subscribeEvents: (listener: (event: DroneEvent) => void) => () => void,
	cleanup: Set<() => void>,
	isClosed: () => boolean,
): Promise<{ routes: NshRouter; backend: Partial<BackendServices>; detach: () => void }> {
	const { createNshRouter } = await import("./router");
	const defaultCwd = options.defaultCwd ?? process.cwd();
	const agentDir = options.agentDir ?? (await import("../session-engine/engine")).getAgentDir();
	try {
		reclaimDeadKnowledgeLeases(agentDir);
	} catch (error) {
		process.stderr.write(`[nsh-host] reclaimDeadKnowledgeLeases failed: ${sanitizeErrorMessage(error)}\n`);
	}
	const backend = typeof options.backend === "function" ? await options.backend(callHost) : options.backend;
	const workspaceRoots = new Set([
		...(isProtectedPath(defaultCwd) ? [] : [defaultCwd]),
		...(options.workspaceRoots ?? []),
		...collectPersistedWorkspaceRoots(agentDir),
	]);
	const messageIds = new Map<string, string>();
	const telemetry = createSessionTelemetryCollector(agentDir);
	let routesRef: NshRouter | undefined;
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
		subscribeEvents,
		invokeRpc: (method, args) => {
			if (!routesRef) return Promise.reject(new Error("NSH router not initialized"));
			return routesRef.invoke(method, args);
		},
		callHost,
		messageIds,
		telemetry,
	};
	const routes = createNshRouter(ctx);
	routesRef = routes;
	if (ctx.activateVault) {
		const { restoreVault } = await import("./handlers/knowledge");
		await restoreVault(ctx).catch((error: unknown) => {
			process.stderr.write(`[nsh-host] restoreVault failed: ${sanitizeErrorMessage(error)}\n`);
		});
	}
	await syncMobileGatewayOnBoot(ctx).catch((error: unknown) => {
		process.stderr.write(`[nsh-host] syncMobileGatewayOnBoot failed: ${sanitizeErrorMessage(error)}\n`);
	});
	const detachTelemetry = telemetry.attach(backend);
	cleanup.add(() => {
		detachTelemetry();
		telemetry.dispose();
	});
	const detach = bridgeBackendEvents(backend, emitEvent, messageIds);
	attachDaemonBackgroundTasks(options, agentDir, defaultCwd, backend, emitEvent, cleanup, isClosed);
	return { routes, backend, detach };
}

/**
 * Starts the pure-Node NSH host daemon over parent/child stdio, wiring `BackendServices` events
 * and all ~40 coarse-grained `DroneClient` RPC methods.
 */
export async function startNshHostDaemon(options: NshHostDaemonOptions): Promise<NshHostDaemon> {
	// Embedded callers with their own streams do not launch the stdio CLI.
	if (!options.stdio || options.stdio.input === process.stdin) assertHostIntegrity();
	const eventListeners = new Set<(event: DroneEvent) => void>();
	const emitEvent = (event: DroneEvent) => {
		server.emitEvent(event);
		for (const listener of eventListeners) {
			try {
				listener(event);
			} catch {
				// Isolate local event subscriber errors from the host event loop.
			}
		}
	};
	const subscribeEvents = (listener: (event: DroneEvent) => void) => {
		eventListeners.add(listener);
		return () => {
			eventListeners.delete(listener);
		};
	};
	const callHost: HostCallInvoker = (method, args, timeout) => server.callHost(method, args, timeout);
	let backend = typeof options.backend === "function" ? undefined : options.backend;
	let detach: (() => void) | undefined;
	const cleanup = new Set<() => void>();
	cleanup.add(() => {
		eventListeners.clear();
	});
	const onUnhandledRejection = (reason: unknown) => {
		process.stderr.write(`[nsh-host] unhandledRejection: ${sanitizeErrorMessage(reason)}\n`);
	};
	process.on("unhandledRejection", onUnhandledRejection);
	cleanup.add(() => {
		process.off("unhandledRejection", onUnhandledRejection);
	});
	let loading: Promise<NshRouter> | undefined;
	let shutdownPromise: Promise<void> | undefined;
	let closed = false;
	const drainCleanup = () => {
		for (const callback of [...cleanup]) {
			cleanup.delete(callback);
			callback();
		}
	};
	const router = () =>
		(loading ??= initializeDaemon(options, callHost, emitEvent, subscribeEvents, cleanup, () => closed).then(
			(init) => {
				backend = init.backend;
				detach = init.detach;
				return init.routes;
			},
		));
	const server = new NshPipeServer({
		...options,
		onInvoke: async (method, args) => (await router()).invoke(method, args),
	});
	async function close() {
		closed = true;
		drainCleanup();
		await server.close();
		try {
			await loading;
		} finally {
			drainCleanup();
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
