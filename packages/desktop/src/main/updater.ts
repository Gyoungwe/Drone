import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createLogger } from "@drone/backend";
import type { UpdateState } from "@drone/shared";
import { app, powerMonitor } from "electron";
import { type CoreUpdateClient, createCoreUpdateClient } from "./core-update/client-updater";
import { createIdleRelaunchController, type IdleRelaunchController } from "./core-update/idle-relaunch";
import { CORE_UPDATE_DIR_NAME, type CoreBootContext } from "./core-update/types";
import { currentDesktopPrefs } from "./desktop-prefs";
import { systemFetch } from "./system-fetch";
import { nextUpdateAction } from "./update-policy";

const log = createLogger("updater");

// electron-updater 是 CJS 且 autoUpdater 用 Object.defineProperty 导出，ESM named import 会报
// "Named export 'autoUpdater' not found" → createRequire 取（打包态 app-update.yml 由 electron-builder 生成）。
const require = createRequire(import.meta.url);
const { autoUpdater } = require("electron-updater") as typeof import("electron-updater");

type Listener = (state: UpdateState) => void;

export interface InitUpdaterOptions {
	readonly coreCtx?: Pick<CoreBootContext, "shellVersion" | "coreVersion" | "shellAbi">;
	readonly userDataDir?: string;
	readonly isBusy?: () => boolean;
}

const listeners = new Set<Listener>();

const state: {
	latestVersion: string | null;
	downloaded: boolean;
	stagedCoreVersion: string | null;
	shellRestartPending: boolean;
	currentPhase: UpdateState["phase"] | null;
	manualInstall: boolean;
	relaunching: boolean;
	coreClient: CoreUpdateClient | null;
	idleRelaunch: IdleRelaunchController | null;
	initialTimer: ReturnType<typeof setTimeout> | null;
	periodicTimer: ReturnType<typeof setInterval> | null;
} = {
	latestVersion: null,
	downloaded: false,
	stagedCoreVersion: null,
	shellRestartPending: false,
	currentPhase: null,
	manualInstall: false,
	relaunching: false,
	coreClient: null,
	idleRelaunch: null,
	initialTimer: null,
	periodicTimer: null,
};

/**
 * mac 上 Squirrel 安装前强制校验代码签名（旧 app 的 designated requirement），
 * adhoc/未签名构建必失败且静默无反应 → 检测出来走手动下载流程；正式签名后自动恢复正常路径
 */
function detectManualInstall(): Promise<boolean> {
	if (process.platform !== "darwin") return Promise.resolve(false);
	const exe = app.getPath("exe");
	const appIndex = exe.indexOf(".app/");
	if (appIndex === -1) return Promise.resolve(true);
	const bundlePath = exe.slice(0, appIndex + ".app".length);
	return new Promise((resolve) => {
		// codesign -dv 的信息输出在 stderr；命令失败（含完全未签名）也按手动安装处理
		// 3s 超时兜底：codesign 卡死（如钥匙串不可用）时走 error 分支回退 manual
		execFile("codesign", ["-dv", bundlePath], { timeout: 3000 }, (error, _stdout, stderr) => {
			if (error) {
				log.warn("codesign check failed, fallback to manual install", error.message);
				resolve(true);
				return;
			}
			resolve(stderr.includes("Signature=adhoc"));
		});
	});
}

export function onUpdateState(cb: Listener): void {
	listeners.add(cb);
}

function emit(next: UpdateState): void {
	if (state.currentPhase === "downloading" || state.currentPhase === "downloaded") {
		if (next.phase === "checking" || next.phase === "not-available") return;
		if (next.phase === "available" && state.currentPhase === "downloaded") return;
	}
	state.currentPhase = next.phase;
	for (const cb of listeners) cb(next);
}

function relaunchForCoreUpdate(): void {
	if (state.relaunching) return;
	state.relaunching = true;
	state.idleRelaunch?.disarm();
	log.info("relaunching to activate staged update", {
		version: state.stagedCoreVersion,
		shellRestartPending: state.shellRestartPending,
	});
	app.relaunch();
	app.quit();
}

/** 标记外部壳体升级（如 macOS Homebrew）已完成，待用户确认后经 app.relaunch() 干净重启 */
export function markShellRestartPending(): void {
	state.shellRestartPending = true;
}

function setupCoreUpdateClient(options?: InitUpdaterOptions): void {
	if (!options?.coreCtx) return;
	const userDataDir = options.userDataDir ?? app.getPath("userData");
	state.coreClient = createCoreUpdateClient({
		baseDir: join(userDataDir, CORE_UPDATE_DIR_NAME),
		shellVersion: options.coreCtx.shellVersion,
		coreVersion: options.coreCtx.coreVersion,
		shellAbi: options.coreCtx.shellAbi,
		fetchImpl: systemFetch,
		getAutoRestartEnabled: () => currentDesktopPrefs().autoRestartCoreUpdate,
		onProgress: (percent, version) => emit({ phase: "downloading", version, percent, kind: "core" }),
		onLog: (level, message, details) => {
			if (level === "error") log.error(message, details);
			else if (level === "warn") log.warn(message, details);
			else log.info(message, details);
		},
	});
	state.idleRelaunch = createIdleRelaunchController({
		isEnabled: () => currentDesktopPrefs().autoRestartCoreUpdate,
		isBusy: options.isBusy ?? (() => true),
		getSystemIdleSeconds: () => powerMonitor.getSystemIdleTime(),
		relaunchAndQuit: () => relaunchForCoreUpdate(),
		onLog: (message, details) => log.info(message, details),
	});
}

/** 初始化 autoUpdater 与核心热更新客户端；dev 模式（未打包）跳过 */
export async function initUpdater(options?: InitUpdaterOptions): Promise<void> {
	if (!app.isPackaged) return;
	state.manualInstall = await detectManualInstall();
	if (state.manualInstall) {
		log.info("unsigned/adhoc build: shell auto-install disabled, shell updates open the release page");
	}
	setupCoreUpdateClient(options);

	autoUpdater.autoDownload = false;
	autoUpdater.autoInstallOnAppQuit = true;
	autoUpdater.autoRunAppAfterInstall = true;

	autoUpdater.on("checking-for-update", () => emit({ phase: "checking" }));
	autoUpdater.on("update-available", (info) => {
		state.latestVersion = info.version;
		emit({ phase: "available", version: info.version, manual: state.manualInstall, kind: "shell" });
	});
	autoUpdater.on("update-not-available", () => emit({ phase: "not-available" }));
	autoUpdater.on("download-progress", (progress) => {
		if (state.latestVersion) {
			emit({
				phase: "downloading",
				version: state.latestVersion,
				percent: Math.round(progress.percent),
				kind: "shell",
			});
		}
	});
	autoUpdater.on("update-downloaded", (info) => {
		state.latestVersion = info.version;
		state.downloaded = true;
		emit({ phase: "downloaded", version: info.version, kind: "shell" });
	});
	autoUpdater.on("error", (error) => {
		log.error("update error", error);
		if (state.downloaded) return;
		if (state.latestVersion) {
			emit({ phase: "available", version: state.latestVersion, manual: state.manualInstall, kind: "shell" });
		} else {
			emit({ phase: "error", message: error instanceof Error ? error.message : String(error) });
		}
	});
}

/**
 * 检查更新：优先尝试免安装核心热更新（Ed25519 验签 + 静默预置 trial 槽），
 * 仅在需要壳体升级或 Release 无核心资产时回退现有 electron-updater / 发布页路径。
 */
export async function checkForUpdates(options?: { silent?: boolean }): Promise<void> {
	if (!app.isPackaged) return;
	if (state.stagedCoreVersion) {
		if (!options?.silent) {
			emit({
				phase: "downloaded",
				version: state.stagedCoreVersion,
				kind: "core",
				autoRestartPending: currentDesktopPrefs().autoRestartCoreUpdate,
			});
		}
		return;
	}
	if (!options?.silent) emit({ phase: "checking" });

	if (state.coreClient) {
		const res = await state.coreClient.checkAndStage();
		if (res.outcome === "staged") {
			state.stagedCoreVersion = res.version;
			state.latestVersion = res.version;
			state.downloaded = true;
			emit({
				phase: "downloaded",
				version: res.version,
				kind: "core",
				autoRestartPending: res.autoRestartPending,
			});
			if (res.autoRestartPending) state.idleRelaunch?.arm(res.version);
			else state.idleRelaunch?.disarm();
			return;
		}
		if (res.outcome === "up-to-date") {
			emit({ phase: "not-available" });
			return;
		}
		if (res.outcome === "shell-required") {
			state.latestVersion = res.version;
			emit({ phase: "available", version: res.version, manual: state.manualInstall, kind: "shell" });
			return;
		}
		if (res.outcome === "busy") return;
		if (res.outcome === "rejected" || res.outcome === "error") {
			const detail = res.outcome === "rejected" ? res.reason : res.message;
			log.warn("core update check did not apply", { outcome: res.outcome, detail });
			if (!options?.silent) emit({ phase: "error", message: detail });
			return;
		}
		// outcome === "no-core-assets": seamlessly fall back to electron-updater below
	}

	try {
		await autoUpdater.checkForUpdates();
	} catch (error) {
		log.error("update check failed", error);
	}
}

/**
 * 下载更新（壳体更新场景）：已发现新版未下载且非 manual → 下载；
 * 未发现新版 → 退化为先检查。
 */
export async function downloadUpdate(): Promise<void> {
	if (!app.isPackaged) return;
	const action = nextUpdateAction({
		latestVersion: state.latestVersion,
		downloaded: state.downloaded,
		manualInstall: state.manualInstall,
	});
	try {
		if (action === "download" && state.latestVersion) {
			emit({ phase: "downloading", version: state.latestVersion, percent: 0, kind: "shell" });
			await autoUpdater.downloadUpdate();
		} else {
			await checkForUpdates();
		}
	} catch (error) {
		log.error("update action failed", error);
	}
}

/**
 * 重启并启用更新：若已预置核心热更新槽位，直接 app.relaunch() + app.quit()
 * （绕过 Squirrel，macOS ad-hoc 构建亦可一键生效）；否则走壳体 quitAndInstall。
 */
export function installUpdate(): void {
	if (state.shellRestartPending) {
		relaunchForCoreUpdate();
		return;
	}
	if (!app.isPackaged) return;
	if (state.stagedCoreVersion) {
		relaunchForCoreUpdate();
		return;
	}
	autoUpdater.quitAndInstall();
}

/** 启动后延迟静默检查一次，之后每 2 小时一次 */
export function scheduleAutoUpdateCheck(): void {
	if (!app.isPackaged) return;
	state.initialTimer = setTimeout(() => {
		void checkForUpdates({ silent: true });
	}, 10_000);
	if (typeof state.initialTimer.unref === "function") state.initialTimer.unref();
	state.periodicTimer = setInterval(
		() => {
			void checkForUpdates({ silent: true });
		},
		2 * 60 * 60 * 1000,
	);
	if (typeof state.periodicTimer.unref === "function") state.periodicTimer.unref();
}

/** 退出清理时停止空闲自动重启与定时检查器 */
export function disposeUpdater(): void {
	state.idleRelaunch?.disarm();
	if (state.initialTimer !== null) {
		clearTimeout(state.initialTimer);
		state.initialTimer = null;
	}
	if (state.periodicTimer !== null) {
		clearInterval(state.periodicTimer);
		state.periodicTimer = null;
	}
}

/** 同步“核心更新空闲自动重启”偏好：关闭时立刻停止轮询定时器（保留磁盘 trial 槽供下次重开生效），重开时恢复 */
export function syncAutoRestartCoreUpdate(enabled: boolean): void {
	if (!enabled) {
		state.idleRelaunch?.disarm();
	} else if (state.stagedCoreVersion) {
		state.idleRelaunch?.arm(state.stagedCoreVersion);
	}
	if (state.stagedCoreVersion) {
		emit({
			phase: "downloaded",
			version: state.stagedCoreVersion,
			kind: "core",
			autoRestartPending: enabled,
		});
	}
}
