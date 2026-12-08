import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app, protocol } from "electron";
import { registerShellDependencyHooks } from "./core-update/module-hooks";
import { confirmActiveSlotHealthy, rollbackTrialSlot, selectBootSlot } from "./core-update/slots";
import {
	BOOT_HEALTH_TIMEOUT_MS,
	CORE_UPDATE_DIR_NAME,
	type CoreBootContext,
	computeShellAbi,
} from "./core-update/types";

interface CoreEntryModule {
	readonly bootDroneCore: (ctx: CoreBootContext) => Promise<void>;
}

const BG_PROTOCOL = "pi-bg";
const HTML_PREVIEW_PROTOCOL = "drone-html";
const SESSION_MEDIA_PROTOCOL = "drone-media";

// Keep the user-facing app name stable: Electron otherwise derives the macOS About label from the package name.
app.setName("Drone");
// 开源 ad-hoc 签名构建不调用 macOS 钥匙串 / Linux Keyring，防止每次安装或升级弹出 "Drone Safe Storage" 密码框。
app.commandLine.appendSwitch("use-mock-keychain");
if (process.platform === "linux") {
	app.commandLine.appendSwitch("password-store", "basic");
}

protocol.registerSchemesAsPrivileged([
	{ scheme: BG_PROTOCOL, privileges: { standard: true, secure: true, supportFetchAPI: true } },
	{ scheme: HTML_PREVIEW_PROTOCOL, privileges: { standard: true, secure: true } },
	{ scheme: SESSION_MEDIA_PROTOCOL, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

function builtinExtensionRoots(): readonly string[] {
	return app.isPackaged
		? ["extension-packages", "harness-package"].map((dir) => join(process.resourcesPath, dir, "node_modules"))
		: ["../../extension-packages/node_modules", "../../../../node_modules"].map((dir) =>
				join(import.meta.dirname, dir),
			);
}

async function loadCoreModule(entryPath: string): Promise<CoreEntryModule> {
	const mod = (await import(pathToFileURL(entryPath).href)) as Partial<CoreEntryModule>;
	if (typeof mod.bootDroneCore !== "function") {
		throw new Error(`Core module missing bootDroneCore export: ${entryPath}`);
	}
	return { bootDroneCore: mod.bootDroneCore };
}

async function bootBuiltinCore(shellVersion: string, shellAbi: string): Promise<void> {
	const builtinCorePath = join(import.meta.dirname, "core.js");
	const mod = await loadCoreModule(builtinCorePath);
	const noop = (): void => undefined;
	await mod.bootDroneCore({
		shellVersion,
		coreVersion: shellVersion,
		shellAbi,
		source: "builtin",
		preloadDir: join(import.meta.dirname, "../preload"),
		rendererDir: join(import.meta.dirname, "../renderer"),
		extensionPackageRoots: builtinExtensionRoots(),
		confirmHealthy: noop,
		reportFatalBootError: (reason) => {
			console.error("[bootstrap] builtin core reported fatal boot error:", reason);
		},
	});
}

async function bootHotSlot(
	baseDir: string,
	shellVersion: string,
	shellAbi: string,
	selection: Extract<ReturnType<typeof selectBootSlot>, { readonly source: "hot-slot" }>,
): Promise<void> {
	const deregisterHooks = registerShellDependencyHooks({
		slotDir: selection.slotDir,
		shellEntryUrl: import.meta.url,
	});
	const state = { settled: false, coreInvoked: false };
	const watchdog =
		selection.slot.status === "trial"
			? setTimeout(() => {
					onFatalBootError(`boot health timeout (${BOOT_HEALTH_TIMEOUT_MS}ms)`);
				}, BOOT_HEALTH_TIMEOUT_MS)
			: null;
	watchdog?.unref();

	const clearWatchdog = (): void => {
		if (watchdog !== null) clearTimeout(watchdog);
	};

	const onConfirmHealthy = (): void => {
		if (state.settled) return;
		state.settled = true;
		clearWatchdog();
		confirmActiveSlotHealthy(baseDir, selection.slot.slotId);
	};

	const onFatalBootError = (reason: string): void => {
		if (state.settled) return;
		state.settled = true;
		clearWatchdog();
		console.error("[bootstrap] hot-slot boot failed, rolling back:", {
			slotId: selection.slot.slotId,
			reason,
		});
		rollbackTrialSlot(baseDir, selection.slot.slotId, reason);
		if (state.coreInvoked) {
			app.relaunch();
			app.exit(0);
		}
	};

	try {
		const mod = await loadCoreModule(selection.mainEntry);
		state.coreInvoked = true;
		await mod.bootDroneCore({
			shellVersion,
			coreVersion: selection.slot.version,
			shellAbi,
			source: "hot-slot",
			slotId: selection.slot.slotId,
			preloadDir: selection.preloadDir,
			rendererDir: selection.rendererDir,
			extensionPackageRoots: selection.extensionPackageRoots,
			...(selection.piPackageDir ? { piPackageDir: selection.piPackageDir } : {}),
			confirmHealthy: onConfirmHealthy,
			reportFatalBootError: onFatalBootError,
		});
	} catch (error) {
		if (!state.settled) {
			const reason = error instanceof Error ? error.message : String(error);
			if (state.coreInvoked) {
				onFatalBootError(reason);
				return;
			}
			state.settled = true;
			clearWatchdog();
			deregisterHooks();
			console.error("[bootstrap] hot-slot import threw before boot, rolling back to builtin:", reason);
			rollbackTrialSlot(baseDir, selection.slot.slotId, reason);
			await bootBuiltinCore(shellVersion, shellAbi);
		}
	}
}

function resolveShellVersion(): string {
	if (app.isPackaged) return app.getVersion();
	try {
		const raw = readFileSync(join(import.meta.dirname, "../../package.json"), "utf8");
		const parsed = JSON.parse(raw) as { version?: unknown };
		if (typeof parsed.version === "string" && parsed.version.trim()) {
			return parsed.version.trim();
		}
	} catch {
		// Fall back to Electron's version if package.json cannot be read in dev mode.
	}
	return app.getVersion();
}

async function bootstrapMain(): Promise<void> {
	const shellVersion = resolveShellVersion();
	if (process.argv.includes("--version")) {
		console.log(shellVersion);
		app.exit(0);
		return;
	}
	const shellAbi = computeShellAbi();
	const builtinRoots = builtinExtensionRoots();

	if (!app.isPackaged) {
		await bootBuiltinCore(shellVersion, shellAbi);
		return;
	}

	const baseDir = join(app.getPath("userData"), CORE_UPDATE_DIR_NAME);
	const selection = selectBootSlot(baseDir, {
		shellVersion,
		shellAbi,
		safeMode: process.argv.includes("--safe-mode"),
		env: process.env,
		builtinExtensionPackageRoots: builtinRoots,
	});
	if (selection.source === "hot-slot") {
		await bootHotSlot(baseDir, shellVersion, shellAbi, selection);
		return;
	}
	await bootBuiltinCore(shellVersion, shellAbi);
}

void app.whenReady().then(() => {
	void bootstrapMain().catch((error: unknown) => {
		console.error("[bootstrap] fatal startup error:", error);
		app.exit(1);
	});
});
