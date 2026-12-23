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
	readonly prewarm?: boolean;
	readonly prewarmDelayMs?: number;
	readonly watchResearchPlans?: boolean;
}

export interface NshHostDaemon {
	readonly server: NshPipeServer;
	readonly router: () => Promise<NshRouter>;
	readonly callHost: HostCallInvoker;
	emitEvent(event: DroneEvent): void;
	shutdown(): Promise<void>;
}

/** Reverse `host_call` bridge for native PDF page rendering (`os.renderPdfPages`). */
export function createHostPdfRenderer(getCallHost: () => HostCallInvoker | null): PdfPageRenderer {
	return async (params) => {
		const callHost = getCallHost();
		if (!callHost) throw new Error("Native PDF renderer unavailable: no NSH host shell attached");
		return (await import("./pdf")).renderStagedPdf(callHost, params);
	};
}

const DARWIN_ROOT_LINKS = new Set(["/var", "/tmp", "/etc"]);
const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasSymlinkAncestorSync(rawPath: string): boolean {
	for (
		let cur = resolve(rawPath), parent = dirname(cur);
		parent !== cur;
		cur = parent, parent = dirname(cur)
	) {
		if (!(process.platform === "darwin" && DARWIN_ROOT_LINKS.has(cur))) {
			if (lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
		}
	}
	return false;
}

function isSafeDir(dirPath: string): boolean {
	const info = lstatSync(dirPath, { throwIfNoEntry: false });
	return Boolean(info && !info.isSymbolicLink() && info.isDirectory());
}

function addSafeDirectoryRoot(roots: Set<string>, rawPath: unknown): void {
	if (typeof rawPath !== "string") return;
	const trimmed = rawPath.trim();
	if (
		!trimmed ||
		trimmed.includes("\0") ||
		!isAbsolute(trimmed) ||
		hasSymlinkAncestorSync(trimmed) ||
		!isSafeDir(trimmed)
	)
		return;
	try {
		const real = realpathSync(trimmed);
		if (!isProtectedPath(real)) roots.add(real);
	} catch {
		// Ignore unreadable directory roots during startup discovery.
	}
}

function readJsonFileBounded(filePath: string): unknown {
	const info = lstatSync(filePath, { throwIfNoEntry: false });
	if (!info || info.isSymbolicLink() || !info.isFile() || info.size > 1024 * 1024) return null;
	try {
		return JSON.parse(readFileSync(filePath, "utf8"), (k, v) => (UNSAFE_JSON_KEYS.has(k) ? undefined : v));
	} catch {
		return null;
	}
}

function collectPersistedWorkspaceRoots(agentDir: string): string[] {
	const roots = new Set<string>();
	addSafeDirectoryRoot(roots, homedir());
	const privDir = droneDir(agentDir);
	if (!isSafeDir(privDir)) return [...roots];
	const roster = readJsonFileBounded(join(privDir, PROJECT_ROSTER_FILE)) as {
		v?: unknown;
		projects?: unknown;
	} | null;
	if (roster?.v === 1 && Array.isArray(roster.projects))
		for (const item of roster.projects) addSafeDirectoryRoot(roots, item);
	const nshDir = join(privDir, "nsh");
	if (!isSafeDir(nshDir)) return [...roots];
	const addField = (rows: unknown, field: "cwd" | "path") => {
		if (!Array.isArray(rows)) return;
		for (const row of rows)
			if (row && typeof row === "object" && !Array.isArray(row) && Object.hasOwn(row, field))
				addSafeDirectoryRoot(roots, (row as Record<string, unknown>)[field]);
	};
	addField(readJsonFileBounded(join(nshDir, "projects.json")), "cwd");
	let entries: string[] = [];
	try {
		entries = readdirSync(nshDir);
	} catch {
		return [...roots];
	}
	for (const name of entries)
		if (name.startsWith("vaults-") && name.endsWith(".json"))
			addField(readJsonFileBounded(join(nshDir, name)), "path");
	return [...roots];
}

const READ_DEDUP_WARM_KEY: Readonly<Record<string, string | null>> = {
	"settings.listProviders": "providers",
	"settings.listModels": null,
	"settings.get": null,
	"sessions.list": "sessions",
	"sessions.listSlashCommands": "slash",
};

function dedupInvokeKey(method: string, args: unknown[]): string | null {
	if (!Object.hasOwn(READ_DEDUP_WARM_KEY, method)) return null;
	const first = method === "settings.listProviders" ? (args[0] as Record<string, unknown> | undefined) : null;
	if (first && (first.forceNetwork === true || first.refresh === true)) return null;
	try {
		return `${method}:${JSON.stringify(args)}`;
	} catch {
		return null;
	}
}

class StartupCoordinator {
	private activeInvokes = 0;
	private readGen = 0;
	private readonly inFlightReads = new Map<string, Promise<unknown>>();
	private readonly inFlightPrewarm = new Map<string, Promise<void>>();
	private readonly warmedKeys = new Set<string>();
	private readonly idleWaiters = new Set<() => void>();
	runInvoke(method: string, args: unknown[], exec: () => Promise<unknown>): Promise<unknown> {
		const warmKey = READ_DEDUP_WARM_KEY[method] ?? (method === "sessions.get" ? "sessions" : null);
		if (warmKey) this.warmedKeys.add(warmKey);
		const key = dedupInvokeKey(method, args);
		if (!key && !Object.hasOwn(READ_DEDUP_WARM_KEY, method)) {
			this.readGen += 1;
			this.inFlightReads.clear();
		}
		const existing = key ? this.inFlightReads.get(key) : undefined;
		if (existing) return existing;
		this.activeInvokes += 1;
		const promise = this.execTracked(key, this.readGen, exec);
		if (key) this.inFlightReads.set(key, promise);
		return promise;
	}
	async runPrewarmStep(key: string, fn: () => unknown, isClosed: () => boolean, quietMs = 0): Promise<void> {
		const ok = () => !isClosed() && !this.warmedKeys.has(key);
		const ready = async () => ok() && (await this.waitIdle(isClosed)) && ok();
		const wasBusy = this.activeInvokes > 0;
		if (!(await ready())) return;
		if (wasBusy && quietMs > 0) {
			await new Promise<void>((r) => setTimeout(r, quietMs).unref?.());
			if (!(await ready())) return;
		}
		const task = this.inFlightPrewarm.get(key) ?? this.execPrewarm(key, fn);
		this.inFlightPrewarm.set(key, task);
		await task;
	}
	dispose(): void {
		const pending = [...this.idleWaiters];
		this.idleWaiters.clear();
		for (const wake of pending) wake();
	}
	private waitIdle(isClosed: () => boolean): Promise<boolean> {
		if (isClosed()) return Promise.resolve(false);
		return this.activeInvokes === 0
			? Promise.resolve(true)
			: new Promise<boolean>((r) => this.idleWaiters.add(() => r(!isClosed())));
	}
	private async execTracked(key: string | null, gen: number, exec: () => Promise<unknown>) {
		try {
			return await exec();
		} finally {
			if (key && this.readGen === gen) this.inFlightReads.delete(key);
			if (--this.activeInvokes === 0) this.dispose();
		}
	}
	private async execPrewarm(key: string, fn: () => unknown): Promise<void> {
		try {
			await fn();
		} catch {
			// non-fatal
		} finally {
			this.inFlightPrewarm.delete(key);
			this.warmedKeys.add(key);
		}
	}
}

interface DaemonInitHooks {
	callHost: HostCallInvoker;
	emitEvent: (event: DroneEvent) => void;
	subscribeEvents: (listener: (event: DroneEvent) => void) => () => void;
	coordinator: StartupCoordinator;
	cleanup: Set<() => void>;
	isClosed: () => boolean;
}

function scheduleDaemonBackground(
	options: NshHostDaemonOptions,
	ctx: Pick<NshHostContext, "agentDir" | "defaultCwd" | "backend">,
	hooks: DaemonInitHooks,
): void {
	if (options.watchResearchPlans !== false && !hooks.isClosed()) {
		const watcher = createResearchPlansWatcher({ agentDir: ctx.agentDir, emitEvent: hooks.emitEvent });
		watcher.start();
		hooks.cleanup.add(() => watcher.stop());
	}
	if (!(options.prewarm ?? (!options.stdio || options.stdio.input === process.stdin)) || hooks.isClosed())
		return;
	const delayMs = Math.max(0, options.prewarmDelayMs ?? 500);
	const quietMs = Math.min(delayMs, 50);
	const steps: Array<readonly [string, () => unknown]> = [
		["providers", () => ctx.backend.settings?.listProviders?.({ forceNetwork: false })],
		["sessions", () => ctx.backend.sessions?.listAllSessions?.()],
		["slash", () => ctx.backend.sessions?.listSlashCommandsForCwd?.(ctx.defaultCwd)],
	];
	const timer = setTimeout(() => {
		void (async () => {
			for (const [key, fn] of steps) {
				if (!hooks.isClosed()) await hooks.coordinator.runPrewarmStep(key, fn, hooks.isClosed, quietMs);
			}
		})();
	}, delayMs);
	timer.unref?.();
	hooks.cleanup.add(() => clearTimeout(timer));
}

function logBootWarn(label: string, error: unknown): void {
	process.stderr.write(`[nsh-host] ${label} failed: ${sanitizeErrorMessage(error)}\n`);
}

async function initializeDaemon(
	options: NshHostDaemonOptions,
	hooks: DaemonInitHooks,
): Promise<{ routes: NshRouter; backend: Partial<BackendServices>; detach: () => void }> {
	const { createNshRouter } = await import("./router");
	const defaultCwd = options.defaultCwd ?? process.cwd();
	const agentDir = options.agentDir ?? (await import("../session-engine/engine")).getAgentDir();
	try {
		reclaimDeadKnowledgeLeases(agentDir);
	} catch (error) {
		logBootWarn("reclaimDeadKnowledgeLeases", error);
	}
	const backend =
		typeof options.backend === "function" ? await options.backend(hooks.callHost) : options.backend;
	const workspaceRoots = new Set([
		...(isProtectedPath(defaultCwd) ? [] : [defaultCwd]),
		...(options.workspaceRoots ?? []),
		...collectPersistedWorkspaceRoots(agentDir),
	]);
	const messageIds = new Map<string, string>();
	const telemetry = createSessionTelemetryCollector(agentDir);
	let routesRef: NshRouter | undefined;
	const ctx: NshHostContext = {
		onClose: (cb) => hooks.cleanup.add(cb),
		backend,
		extensionRoots: options.extensionRoots,
		activateVault: options.activateVault,
		projectSpace: options.projectSpace,
		agentDir,
		defaultCwd,
		workspaceRoots,
		emitEvent: hooks.emitEvent,
		subscribeEvents: hooks.subscribeEvents,
		invokeRpc: (m, a) =>
			routesRef ? routesRef.invoke(m, a) : Promise.reject(new Error("NSH router not initialized")),
		callHost: hooks.callHost,
		messageIds,
		telemetry,
	};
	const routes = createNshRouter(ctx);
	routesRef = routes;
	if (ctx.activateVault)
		await (await import("./handlers/knowledge"))
			.restoreVault(ctx)
			.catch((e: unknown) => logBootWarn("restoreVault", e));
	await syncMobileGatewayOnBoot(ctx).catch((e: unknown) => logBootWarn("syncMobileGatewayOnBoot", e));
	const detachTelemetry = telemetry.attach(backend);
	hooks.cleanup.add(() => {
		detachTelemetry();
		telemetry.dispose();
	});
	const detach = bridgeBackendEvents(backend, hooks.emitEvent, messageIds);
	scheduleDaemonBackground(options, ctx, hooks);
	return { routes, backend, detach };
}

function notifyLocalListeners(listeners: Set<(event: DroneEvent) => void>, event: DroneEvent): void {
	for (const listener of listeners) {
		try {
			listener(event);
		} catch {
			// Isolate local event subscriber errors.
		}
	}
}

/** Starts the pure-Node NSH host daemon over parent/child stdio. */
export async function startNshHostDaemon(options: NshHostDaemonOptions): Promise<NshHostDaemon> {
	if (!options.stdio || options.stdio.input === process.stdin) assertHostIntegrity();
	const eventListeners = new Set<(event: DroneEvent) => void>();
	const emitEvent = (event: DroneEvent) => {
		server.emitEvent(event);
		notifyLocalListeners(eventListeners, event);
	};
	const subscribeEvents = (listener: (event: DroneEvent) => void) => {
		eventListeners.add(listener);
		return () => void eventListeners.delete(listener);
	};
	const callHost: HostCallInvoker = (method, args, timeout) => server.callHost(method, args, timeout);
	let backend = typeof options.backend === "function" ? undefined : options.backend;
	let detach: (() => void) | undefined;
	const coordinator = new StartupCoordinator();
	const cleanup = new Set<() => void>([() => eventListeners.clear(), () => coordinator.dispose()]);
	const onRejection = (reason: unknown) => logBootWarn("unhandledRejection", reason);
	process.on("unhandledRejection", onRejection);
	cleanup.add(() => void process.off("unhandledRejection", onRejection));
	let loading: Promise<NshRouter> | undefined;
	let shutdownPromise: Promise<void> | undefined;
	let closed = false;
	const drainCleanup = () => {
		const tasks = [...cleanup];
		cleanup.clear();
		for (const cb of tasks) cb();
	};
	const hooks: DaemonInitHooks = {
		callHost,
		emitEvent,
		subscribeEvents,
		coordinator,
		cleanup,
		isClosed: () => closed,
	};
	const router = () =>
		(loading ??= initializeDaemon(options, hooks).then((init) => {
			({ backend, detach } = init);
			return init.routes;
		}));
	const server = new NshPipeServer({
		...options,
		onInvoke: (m, a) => coordinator.runInvoke(m, a, async () => (await router()).invoke(m, a)),
	});
	const shutdown = () =>
		(shutdownPromise ??= (async () => {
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
		})());
	try {
		if (backend) await router();
		const { input = process.stdin, output = process.stdout } = options.stdio ?? {};
		server.attachStdio(input, output, () => void shutdown());
	} catch (error) {
		await shutdown();
		throw error;
	}
	return { server, router, callHost, emitEvent, shutdown };
}
