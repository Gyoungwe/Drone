import "./pi-package-dir";
import "./dev-agent-dir";
import "./fix-path";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type BackendServices,
	canonical,
	createBackend,
	createLogger,
	initLogging,
	setReplyLanguage,
} from "@drone/backend";
import { app, BrowserWindow, dialog, Menu, nativeTheme, net, protocol } from "electron";
import { registerAppLifecycle, reportShutdownError } from "./app-lifecycle";
import { backgroundsDir } from "./background";
import { botHostOptions, bundledResourcePath, devCollaborationSkillPaths } from "./bundled-resources";
import { authorizeComputeOperation } from "./compute-approval";
import { consoleDedupLogLine, consoleSignature, createConsoleDeduper } from "./console-dedup";
import type { CoreBootContext } from "./core-update/types";
import { electronDesktopHost, launchedHidden } from "./desktop-host";
import { applyDesktopPrefs } from "./desktop-prefs";
import { applyExtraCaCerts } from "./extra-ca-certs";
import { applyDefaultKnowledgeDir } from "./host-env";
import { HTML_PREVIEW_PROTOCOL, handleHtmlPreviewRequest } from "./html-preview-protocol";
import { registerIpc, sendToRenderer } from "./ipc";
import { migrateLegacyUserDir } from "./legacy-migration";
import { buildMenuTemplate } from "./menu";
import { startMobileGateway, stopMobileGateway } from "./mobile-gateway/bootstrap";
import { createElectronPdfPageRenderer, type ElectronPdfPageRendererHandle } from "./pdf-page-renderer";
import { bundledPresetDir, installBundledPresetOnFirstRun } from "./preset-installer";
import { researchSkillPackPaths } from "./research-skill-packs";
import { configureResearchSkillUpdater, readResearchSkillPackInstall } from "./research-skill-updater";
import { handleSessionMediaRequest, SESSION_MEDIA_PROTOCOL } from "./session-media-protocol";
import { configureSkillRepositoryManager } from "./skill-repositories";
import { readSshConfigHosts } from "./ssh-config";
import { systemFetch } from "./system-fetch";
import { desktopSystemPrompt } from "./system-prompt";
import { loadUiState } from "./ui-state";
import { disposeUpdater, initUpdater, scheduleAutoUpdateCheck } from "./updater";
import { applyChromeTheme, createWindow, getAppWindows, isHelperWindow, resolveTheme } from "./window";

const log = createLogger("main");
const BG_PROTOCOL = "pi-bg";
const HEARTBEAT_INTERVAL_MS = 60_000;
const RELOAD_WINDOW_MS = 30_000;
const MAX_AUTO_RELOADS = 3;

interface CoreRuntimeState {
	backendServices?: BackendServices;
	latestIncidentSnapshot?: ReturnType<typeof buildIncidentSnapshot>;
	pdfRenderer?: ElectronPdfPageRendererHandle;
	healthyConfirmed: boolean;
}

const runtimeState: CoreRuntimeState = { healthyConfirmed: false };

function summarizeRates(
	rates: Map<string, { window60s: number[]; lastEventAt: number }>,
	now = Date.now(),
): { id: string; rate1m: number; lastEventAgeMs: number }[] {
	return [...rates.entries()].map(([id, r]) => ({
		id: id.slice(0, 8),
		rate1m: r.window60s.reduce((a, b) => a + b, 0),
		lastEventAgeMs: Math.max(0, now - r.lastEventAt),
	}));
}

function summarizeProcesses(metrics: ReturnType<typeof app.getAppMetrics>) {
	return metrics
		.filter((m) => m.type === "Tab" || m.type === "GPU")
		.map((m) => ({ type: m.type, memoryMb: Math.round(m.memory.workingSetSize / 1024) }));
}

function buildIncidentSnapshot(details: { reason: string; exitCode: number }) {
	return {
		reason: details.reason,
		exitCode: details.exitCode,
		processes: summarizeProcesses(app.getAppMetrics()),
		sessions: summarizeRates(runtimeState.backendServices?.sessions.getEventRates() ?? new Map()),
		uptimeMs: Math.round(process.uptime() * 1000),
	};
}

function registerProtocols(): void {
	protocol.handle(BG_PROTOCOL, (request) => {
		const name = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, "");
		if (!/^[\w.-]+$/.test(name)) return new Response("invalid background name", { status: 400 });
		return net.fetch(pathToFileURL(join(backgroundsDir(), name)).toString());
	});
	protocol.handle(HTML_PREVIEW_PROTOCOL, handleHtmlPreviewRequest);
	protocol.handle(SESSION_MEDIA_PROTOCOL, handleSessionMediaRequest);
}

function handleRendererCrashLoop(contents: Electron.WebContents): void {
	const win = BrowserWindow.fromWebContents(contents);
	const options: Electron.MessageBoxOptions = {
		type: "error",
		title: "Drone",
		message: "界面进程反复崩溃",
		detail: "自动恢复已暂停，避免崩溃循环。可重试加载或退出（后台任务不受影响）。",
		buttons: ["重新加载", "退出"],
		defaultId: 0,
		noLink: true,
	};
	void (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)).then(({ response }) => {
		if (response === 0) contents.reload();
		else app.quit();
	});
}

function attachRendererDiagnostics(ctx: CoreBootContext) {
	const crashLog = createLogger("renderer");
	const consoleDedup = createConsoleDeduper();
	const crashReloads: number[] = [];

	app.on("web-contents-created", (_e, contents) => {
		contents.on("render-process-gone", (_event, details) => {
			if (runtimeState.pdfRenderer?.ownsWebContents(contents.id)) return;
			crashLog.error("render process gone", details);
			if (details.reason === "clean-exit") return;
			if (!runtimeState.healthyConfirmed) {
				ctx.reportFatalBootError(`renderer gone before ready: ${details.reason} (${details.exitCode})`);
			}
			runtimeState.latestIncidentSnapshot = buildIncidentSnapshot(details);
			crashLog.error("incident snapshot", runtimeState.latestIncidentSnapshot);
			const now = Date.now();
			while (crashReloads.length > 0 && now - (crashReloads[0] ?? 0) > RELOAD_WINDOW_MS) crashReloads.shift();
			if (crashReloads.length >= MAX_AUTO_RELOADS) {
				crashLog.error("renderer crash loop, auto reload suspended", {
					windowMs: RELOAD_WINDOW_MS,
					count: crashReloads.length,
				});
				crashReloads.length = 0;
				handleRendererCrashLoop(contents);
				return;
			}
			crashReloads.push(now);
			crashLog.info("renderer crashed, auto reloading", {
				reason: details.reason,
				exitCode: details.exitCode,
			});
			contents.reload();
		});
		contents.on("unresponsive", () => crashLog.warn("renderer unresponsive"));
		contents.on("console-message", (details) => {
			const { level, message, lineNumber, sourceId } = details;
			if (level === "error") {
				const decision = consoleDedup.observe(consoleSignature(message, sourceId));
				if (decision.summary) crashLog.error(...consoleDedupLogLine(decision.summary));
				else if (decision.logFull)
					crashLog.error("renderer console", { message, line: lineNumber, sourceId });
			} else {
				crashLog.debug("renderer console", { message, line: lineNumber, sourceId });
			}
		});
	});
	return { crashLog, consoleDedup };
}

function startHeartbeatTimers(
	crashLog: ReturnType<typeof createLogger>,
	consoleDedup: ReturnType<typeof createConsoleDeduper>,
): void {
	const heartbeat = setInterval(() => {
		try {
			const tabs = app.getAppMetrics().filter((m) => m.type === "Tab");
			const rendererMemoryMb = Math.round(tabs.reduce((sum, m) => sum + m.memory.workingSetSize, 0) / 1024);
			crashLog.info("renderer heartbeat", {
				rendererMemoryMb,
				sessions: summarizeRates(runtimeState.backendServices?.sessions.getEventRates() ?? new Map()),
			});
		} catch (err) {
			crashLog.warn("renderer heartbeat failed", err);
		}
	}, HEARTBEAT_INTERVAL_MS);
	heartbeat.unref();

	const consoleFlush = setInterval(() => {
		for (const summary of consoleDedup.flush()) crashLog.error(...consoleDedupLogLine(summary));
	}, HEARTBEAT_INTERVAL_MS);
	consoleFlush.unref();
}

async function prepareRuntimeEnvironment(ctx: CoreBootContext): Promise<string> {
	if (ctx.source === "hot-slot") {
		process.env.DRONE_CORE_SLOT_DIR = dirname(ctx.preloadDir);
	} else {
		delete process.env.DRONE_CORE_SLOT_DIR;
	}
	if (ctx.piPackageDir && existsSync(ctx.piPackageDir)) {
		process.env.PI_PACKAGE_DIR = ctx.piPackageDir;
	}
	applyDefaultKnowledgeDir(process.env, app.getPath("userData"));
	if (process.env.DRONE_KNOWLEDGE_DIR?.trim()) {
		process.env.DRONE_KNOWLEDGE_DIR = canonical(process.env.DRONE_KNOWLEDGE_DIR.trim());
	}
	if (process.env.PI_CODING_AGENT_DIR?.trim()) {
		process.env.PI_CODING_AGENT_DIR = canonical(process.env.PI_CODING_AGENT_DIR.trim());
	}
	setReplyLanguage(
		(await loadUiState())?.language ?? (app.getLocale().toLowerCase().startsWith("zh") ? "zh" : "en"),
	);
	if (process.platform === "win32") {
		process.env.PYTHONUTF8 ||= "1";
		process.env.PYTHONIOENCODING ||= "utf-8";
	}
	return canonical(process.env.PI_CODING_AGENT_DIR?.trim() || join(app.getPath("home"), ".pi", "agent"));
}

async function initBackendServices(ctx: CoreBootContext, agentDir: string): Promise<BackendServices> {
	const userDataDir = app.getPath("userData");
	configureResearchSkillUpdater({ agentDir, userDataDir });
	configureSkillRepositoryManager(userDataDir);
	const installedResearchSkills = readResearchSkillPackInstall(userDataDir);
	for (const warning of installedResearchSkills.warnings) log.warn(warning);
	const researchSkillPacks = researchSkillPackPaths(bundledResourcePath("research-skills"), {
		includeAcademic: false,
		sourceRoots: installedResearchSkills.sourceRoots,
		sourcePins: installedResearchSkills.sourcePins,
	});
	for (const warning of researchSkillPacks.warnings) log.warn(warning);
	const presetDir = bundledPresetDir(app.isPackaged, process.resourcesPath);
	await installBundledPresetOnFirstRun({ presetDir, userDataDir, agentDir }).catch((error) =>
		log.error("Bundled preset install failed", error),
	);

	const pdfPageRenderer = createElectronPdfPageRenderer({
		preloadPath: join(ctx.preloadDir, "pdf-render.cjs"),
		rendererHtmlPath: join(ctx.rendererDir, "pdf-render.html"),
	});
	runtimeState.pdfRenderer = pdfPageRenderer;

	const services = createBackend({
		userDataDir,
		fetchImpl: systemFetch,
		...botHostOptions(),
		computeAuthorizeRemoteOperation: authorizeComputeOperation,
		computeSshConfig: () => readSshConfigHosts(),
		renderPdfPages: pdfPageRenderer.renderPdfPages,
		pdfAllowedRoots: (sessionCwd) => [
			sessionCwd,
			...(process.env.DRONE_KNOWLEDGE_DIR ? [process.env.DRONE_KNOWLEDGE_DIR] : []),
			join(userDataDir, "knowledge"),
			join(agentDir, "drone"),
		],
		projectsDir: join(userDataDir, "inquiry-projects"),
		legacyInquiryDir: join(userDataDir, "inquiry"),
		desktopIntegration: {
			appendSystemPrompt: desktopSystemPrompt(),
			extensionPackageRoots: [...ctx.extensionPackageRoots],
			additionalSkillPaths: [...devCollaborationSkillPaths(), ...researchSkillPacks.paths],
			getAdditionalSkillPaths: () => readResearchSkillPackInstall(userDataDir).additionalSkillPaths,
			additionalPromptTemplatePaths: researchSkillPacks.promptPaths,
		},
	});
	services.runtime.registerDisposable?.({ dispose: () => pdfPageRenderer.dispose() });
	await services.sessions.init();
	return services;
}

function registerAppMenusAndShutdown() {
	if (process.platform !== "darwin") Menu.setApplicationMenu(null);
	else Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate(app.getName())));
	nativeTheme.on("updated", () => applyChromeTheme(nativeTheme.themeSource));
	app.on("window-all-closed", () => {
		if (process.platform !== "darwin") app.quit();
	});
	return registerAppLifecycle(app, {
		log,
		cleanup: async () => {
			disposeUpdater();
			runtimeState.pdfRenderer?.dispose();
			log.info("app shutdown: stopping mobile gateway");
			await stopMobileGateway();
			log.info("app shutdown: disposing backend services");
			await runtimeState.backendServices?.dispose();
			log.info("app shutdown: backend services disposed");
		},
		onShutdownError: (error) => reportShutdownError(error, { log, dialog, app }),
	});
}

function createCoreBusyDetector(backendServices: BackendServices): {
	readonly isBusy: () => boolean;
	readonly markTrustResponded: (requestId: string) => void;
} {
	const pendingAskIds = new Set<string>();
	const pendingTrustIds = new Set<string>();
	backendServices.sessions.onAskRequest((req) => {
		pendingAskIds.add(req.id);
	});
	backendServices.sessions.onAskResolved?.((res) => {
		pendingAskIds.delete(res.requestId);
	});
	backendServices.sessions.onTrustRequest((req) => {
		pendingTrustIds.add(req.id);
	});
	return {
		markTrustResponded: (requestId) => {
			pendingTrustIds.delete(requestId);
		},
		isBusy: () => {
			try {
				if (pendingAskIds.size > 0 || pendingTrustIds.size > 0) return true;
				if (backendServices.approvals.listPending().length > 0) return true;
				return backendServices.sessions.listActiveSessionRuntime().some((s) => s.streaming || s.compacting);
			} catch {
				return true;
			}
		},
	};
}

/** Hot-swappable desktop core entry invoked by the immutable shell bootstrapper (`bootstrap.ts`). */
export async function bootDroneCore(ctx: CoreBootContext): Promise<void> {
	initLogging(join(app.getPath("userData"), "logs"));
	applyExtraCaCerts(process.env);
	log.info("app ready", {
		shellVersion: ctx.shellVersion,
		coreVersion: ctx.coreVersion,
		source: ctx.source,
		slotId: ctx.slotId,
		userData: app.getPath("userData"),
	});
	const appLifecycle = registerAppMenusAndShutdown();
	await migrateLegacyUserDir();
	registerProtocols();
	const { crashLog, consoleDedup } = attachRendererDiagnostics(ctx);
	process.on("uncaughtException", (err) => log.error("uncaught exception", err));
	process.on("unhandledRejection", (reason) => log.error("unhandled rejection", reason));

	const agentDir = await prepareRuntimeEnvironment(ctx);
	const backendServices = await initBackendServices(ctx, agentDir);
	runtimeState.backendServices = backendServices;
	startHeartbeatTimers(crashLog, consoleDedup);

	const busyDetector = createCoreBusyDetector(backendServices);
	registerIpc(backendServices, ctx, busyDetector.markTrustResponded);
	await startMobileGateway(backendServices, sendToRenderer, { staticDir: ctx.rendererDir });
	await initUpdater({
		coreCtx: ctx,
		userDataDir: app.getPath("userData"),
		isBusy: busyDetector.isBusy,
	});
	scheduleAutoUpdateCheck();
	log.info("core ready", {
		shellVersion: ctx.shellVersion,
		coreVersion: ctx.coreVersion,
		source: ctx.source,
	});

	const uiState = await loadUiState();
	nativeTheme.themeSource = uiState?.theme ?? "system";
	applyDesktopPrefs(uiState?.desktop, electronDesktopHost, app.isPackaged);
	app.on("browser-window-created", (_event, win) => {
		win.on("closed", () => {
			if (!isHelperWindow(win) && process.platform !== "darwin" && getAppWindows().length === 0) {
				runtimeState.pdfRenderer?.dispose();
			}
		});
	});
	const windowPaths = { preloadDir: ctx.preloadDir, rendererDir: ctx.rendererDir };
	const mainWin = createWindow(resolveTheme(uiState?.theme), launchedHidden, windowPaths);
	mainWin.webContents.once("did-finish-load", () => {
		if (!runtimeState.healthyConfirmed) {
			runtimeState.healthyConfirmed = true;
			ctx.confirmHealthy();
		}
	});
	appLifecycle.onActivate(() => {
		if (getAppWindows().length === 0) createWindow(resolveTheme(uiState?.theme), false, windowPaths);
	});
}
