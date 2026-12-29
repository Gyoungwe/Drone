import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { BackendServices } from "../create-backend";
import { reclaimDeadKnowledgeLeases } from "../extensions/knowledge-reader";
import { SleepHygieneIdleScheduler } from "../extensions/local-embed-host";
import type { PdfPageRenderer } from "../extensions/pdf-render-bridge";
import { loadBundledPiCoreLibrary } from "../extensions/pi-core-library";
import {
	persistSleepHygieneReport,
	selectRecentTrustedProjects,
} from "../extensions/sleep-hygiene-scheduler";
import { PROJECT_ROSTER_FILE } from "../project/project-roster";
import type { ProjectSpaceService } from "../project/project-space";
import { MemorySyncBus } from "../services/memory-sync-bus";
import { droneDir } from "../storage/drone-dir";
import { SessionActivityTracker } from "./activity-classifier";
import { bridgeBackendEvents } from "./events-bridge";
import { syncMobileGatewayOnBoot } from "./handlers/mobile-link-handler";
import { createResearchPlansWatcher } from "./handlers/research-plans-watcher";
import { createSessionTelemetryCollector } from "./handlers/session-telemetry";
import { isProtectedPath } from "./handlers/settings-guards";
import { startBackgroundUpdateScheduler } from "./handlers/updates";
import { captureInterruptedSessionsSnapshot } from "./handlers/updates-interrupted";
import {
	assertHostIntegrity,
	consumeVerifiedHostIntegrity,
	type HostIntegrityResult,
	sanitizeErrorMessage,
} from "./hardening";
import type { NshRouter } from "./router";
import { StartupCoordinator } from "./startup-coordinator";
import { NshPipeServer } from "./transport";
import type { DroneEvent, HostCallInvoker, NshHostContext, UiSafeModeReason } from "./types";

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
	readonly verifiedIntegrity?: HostIntegrityResult;
	readonly watchResearchPlans?: boolean;
	readonly autoUpdateCheck?: boolean;
	readonly autoUpdateInitialDelayMs?: number;
	readonly safeMode?: boolean;
	readonly safeModeReason?: UiSafeModeReason;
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
	const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
	if (!trimmed || trimmed.includes("\0") || !isAbsolute(trimmed)) return;
	if (hasSymlinkAncestorSync(trimmed) || !isSafeDir(trimmed)) return;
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

function addSlideDeckRoots(roots: Set<string>, privDir: string): void {
	const raw = readJsonFileBounded(join(privDir, "slides", "decks.json"));
	const rows = Array.isArray(raw) ? raw : (raw as { decks?: unknown } | null)?.decks;
	if (!Array.isArray(rows)) return;
	for (const row of rows) {
		if (!row || typeof row !== "object" || Array.isArray(row)) continue;
		addSafeDirectoryRoot(roots, (row as Record<string, unknown>).deckDir);
		addSafeDirectoryRoot(roots, (row as Record<string, unknown>).workspaceCwd);
	}
}

export function collectPersistedWorkspaceRoots(agentDir: string): string[] {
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
	addSlideDeckRoots(roots, privDir);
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

interface DaemonInitHooks {
	callHost: HostCallInvoker;
	emitEvent: (event: DroneEvent) => void;
	subscribeEvents: (listener: (event: DroneEvent) => void) => () => void;
	coordinator: StartupCoordinator;
	cleanup: Set<() => void>;
	isClosed: () => boolean;
}

function schedulePrewarm(options: NshHostDaemonOptions, ctx: NshHostContext, hooks: DaemonInitHooks): void {
	const delayMs = Math.max(0, options.prewarmDelayMs ?? 500);
	const quietMs = Math.min(delayMs, 50);
	const slashDelayMs = options.prewarmDelayMs === undefined ? 2500 : delayMs;
	const run = (key: string, fn: () => unknown) =>
		hooks.isClosed() ? undefined : hooks.coordinator.runPrewarmStep(key, fn, hooks.isClosed, quietMs);
	let lightDone = Promise.resolve();
	const timer = setTimeout(() => {
		lightDone = (async () => {
			await run("providers", () => ctx.backend.settings?.listProviders?.({ forceNetwork: false }));
			await run("sessions", () => ctx.backend.sessions?.listAllSessions?.());
		})();
	}, delayMs);
	const slashTimer = setTimeout(() => {
		void lightDone
			.catch(() => undefined)
			.then(() => run("slash", () => ctx.backend.sessions?.listSlashCommandsForCwd?.(ctx.defaultCwd)));
	}, slashDelayMs);
	timer.unref?.();
	slashTimer.unref?.();
	hooks.cleanup.add(() => {
		clearTimeout(timer);
		clearTimeout(slashTimer);
	});
}

function scheduleDaemonBackground(
	options: NshHostDaemonOptions,
	ctx: NshHostContext,
	hooks: DaemonInitHooks,
): void {
	const interactive = !options.stdio || options.stdio.input === process.stdin;
	if (options.watchResearchPlans !== false && !hooks.isClosed()) {
		const watcher = createResearchPlansWatcher({ agentDir: ctx.agentDir, emitEvent: hooks.emitEvent });
		watcher.start();
		hooks.cleanup.add(() => watcher.stop());
	}
	if ((options.autoUpdateCheck ?? interactive) && !hooks.isClosed()) {
		startBackgroundUpdateScheduler(ctx, { autoUpdateInitialDelayMs: options.autoUpdateInitialDelayMs }, (m) =>
			logBootWarn("autoUpdate", m),
		);
	}
	if (!hooks.isClosed() && options.prewarm !== false) {
		const sleepScheduler = new SleepHygieneIdleScheduler({
			agentDir: ctx.agentDir,
			isIdle: () =>
				!hooks.isClosed() &&
				(ctx.backend.sessions?.listActiveSessionRuntime?.() ?? []).every((rt) => !rt.streaming),
			loadSleepHygiene: () => loadBundledPiCoreLibrary(options.extensionRoots),
			listProjectCwds: async () => {
				const sessions = (await ctx.backend.sessions?.listAllSessions?.().catch(() => [])) ?? [];
				return selectRecentTrustedProjects(sessions, {
					isProtected: (dir) => isProtectedPath(dir) || hasSymlinkAncestorSync(dir),
					isTrusted: (dir) => !ctx.backend.projectTrust || ctx.backend.projectTrust.read(dir).trusted,
				});
			},
			embedBridge: ctx.backend.localEmbed,
			onReport: (report, meta) =>
				persistSleepHygieneReport(
					{ agentDir: ctx.agentDir, syncBus: ctx.memorySyncBus, emitEvent: hooks.emitEvent },
					report,
					meta,
				),
			onError: (err) => logBootWarn("sleepHygiene", err),
		});
		sleepScheduler.start();
		hooks.cleanup.add(() => sleepScheduler.stop());
	}
	if ((options.prewarm ?? interactive) && !hooks.isClosed()) schedulePrewarm(options, ctx, hooks);
}

function logBootWarn(label: string, error: unknown): void {
	process.stderr.write(`[nsh-host] ${label} failed: ${sanitizeErrorMessage(error)}\n`);
}

async function initializeDaemon(
	options: NshHostDaemonOptions,
	hooks: DaemonInitHooks,
): Promise<{ routes: NshRouter; backend: Partial<BackendServices>; detach: () => void; agentDir: string }> {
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
	const activityTracker = new SessionActivityTracker();
	const telemetry = createSessionTelemetryCollector(agentDir);
	const memorySyncBus = new MemorySyncBus(hooks.emitEvent, { agentDir });
	backend.attachMemorySyncBus?.(memorySyncBus);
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
			routesRef
				? hooks.coordinator.runInvoke(m, a, () => (routesRef as NshRouter).invoke(m, a))
				: Promise.reject(new Error("NSH router not initialized")),
		callHost: hooks.callHost,
		messageIds,
		activityTracker,
		telemetry,
		memorySyncBus,
		hostEntrySha256: options.verifiedIntegrity?.entrySha256 ?? null,
		safeMode: options.safeMode,
		safeModeReason: options.safeModeReason,
	};
	const routes = createNshRouter(ctx);
	routesRef = routes;
	if (ctx.activateVault)
		await (await import("./handlers/knowledge"))
			.restoreVault(ctx)
			.catch((e: unknown) => logBootWarn("restoreVault", e));
	await syncMobileGatewayOnBoot(ctx).catch((e: unknown) => logBootWarn("syncMobileGatewayOnBoot", e));
	hooks.cleanup.add(telemetry.attach(backend));
	hooks.cleanup.add(() => telemetry.dispose());
	const detach = bridgeBackendEvents(backend, hooks.emitEvent, messageIds, activityTracker, agentDir);
	scheduleDaemonBackground(options, ctx, hooks);
	return { routes, backend, detach, agentDir };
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
function assertStdioIntegrity({ stdio, verifiedIntegrity }: NshHostDaemonOptions): void {
	if ((!stdio || stdio.input === process.stdin) && !consumeVerifiedHostIntegrity(verifiedIntegrity))
		assertHostIntegrity();
}

/** Starts the pure-Node NSH host daemon over parent/child stdio. */
export async function startNshHostDaemon(options: NshHostDaemonOptions): Promise<NshHostDaemon> {
	assertStdioIntegrity(options);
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
	let daemonAgentDir = options.agentDir;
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
			daemonAgentDir = init.agentDir;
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
				if (backend && daemonAgentDir) {
					await captureInterruptedSessionsSnapshot(
						{ agentDir: daemonAgentDir, backend },
						{ reason: "shutdown" },
					).catch(() => undefined);
				}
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
