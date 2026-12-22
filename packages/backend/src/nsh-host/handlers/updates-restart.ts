import { type SpawnOptions, spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { AppRestartResult } from "../types";

const UNSUPPORTED_MESSAGE = "当前为开发模式或未检测到打包路径，请手动重启应用";
const RELAUNCH_MESSAGE = "正在重启应用以加载新版本";
const WINDOWS_EXE_RE = /(?:^|[\\/])Drone\.exe$/i;
const EXIT_SIGNAL_DELAY_MS = 150;

const MACOS_RELAUNCH_SCRIPT = [
	"i=0",
	'while [ "$i" -lt 150 ]; do',
	'  kill -0 "$DRONE_RELAUNCH_PPID" 2>/dev/null || break',
	"  sleep 0.1",
	"  i=$((i + 1))",
	"done",
	'if kill -0 "$DRONE_RELAUNCH_PPID" 2>/dev/null; then',
	'  echo "[drone-restart] parent PID $DRONE_RELAUNCH_PPID did not exit within 15s; aborting relaunch" >&2',
	"  exit 1",
	"fi",
	'exec /usr/bin/open -n "$DRONE_RELAUNCH_APP"',
].join("\n");

const WINDOWS_RELAUNCH_SCRIPT = [
	"$pidNum = [int]$env:DRONE_RELAUNCH_PPID",
	"for ($i = 0; $i -lt 150; $i++) {",
	"  if (-not (Get-Process -Id $pidNum -ErrorAction SilentlyContinue)) { break }",
	"  Start-Sleep -Milliseconds 100",
	"}",
	'if (Get-Process -Id $pidNum -ErrorAction SilentlyContinue) { [Console]::Error.WriteLine("[drone-restart] parent PID $pidNum did not exit within 15s; aborting relaunch"); exit 1 }',
	"Start-Process -FilePath $env:DRONE_RELAUNCH_EXE",
].join("; ");

export interface RestartAppOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly parentPid?: number;
	readonly spawnImpl?: (
		cmd: string,
		args: readonly string[],
		opts: SpawnOptions,
	) => { unref(): void; on?: (event: string, listener: (...args: unknown[]) => void) => unknown };
	readonly scheduleSignal?: (parentPid: number) => void;
}

function isSafeAbsolutePath(raw: string | undefined): raw is string {
	const trimmed = raw?.trim() ?? "";
	if (!trimmed || trimmed.includes("\0") || trimmed.includes("\r") || trimmed.includes("\n")) return false;
	if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) return false;
	return isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed);
}

function buildCleanRelaunchEnv(env: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
	const clean: NodeJS.ProcessEnv = {};
	for (const [key, val] of Object.entries(env)) {
		if (key.toUpperCase().startsWith("DRONE_")) continue;
		clean[key] = val;
	}
	return { ...clean, ...extra };
}

export function resolveMacosAppBundlePath(rawExecPath: string): string | null {
	if (!isSafeAbsolutePath(rawExecPath)) return null;
	const resolvedExec = resolve(rawExecPath.trim());
	try {
		const execStat = lstatSync(resolvedExec);
		if (execStat.isSymbolicLink() || !execStat.isFile()) return null;
	} catch {
		return null;
	}
	const macOsDir = dirname(resolvedExec);
	const contentsDir = dirname(macOsDir);
	const appDir = dirname(contentsDir);
	if (
		basename(macOsDir) !== "MacOS" ||
		basename(contentsDir) !== "Contents" ||
		!basename(appDir).endsWith(".app")
	) {
		return null;
	}
	try {
		const st = lstatSync(appDir);
		return !st.isSymbolicLink() && st.isDirectory() ? appDir : null;
	} catch {
		return null;
	}
}

export function resolveWindowsExePath(rawExecPath: string): string | null {
	if (!isSafeAbsolutePath(rawExecPath)) return null;
	const trimmed = rawExecPath.trim();
	if (trimmed.split(/[\\/]/).some((seg) => seg === "..")) return null;
	if (!WINDOWS_EXE_RE.test(trimmed)) return null;
	try {
		const st = lstatSync(trimmed);
		return !st.isSymbolicLink() && st.isFile() ? trimmed : null;
	} catch {
		return null;
	}
}

function defaultScheduleParentSignal(parentPid: number): void {
	if (!Number.isSafeInteger(parentPid) || parentPid <= 1) return;
	const timer = setTimeout(() => {
		try {
			process.kill(parentPid, "SIGTERM");
		} catch {
			// Parent process may already have exited.
		}
	}, EXIT_SIGNAL_DELAY_MS);
	timer.unref();
}

function unsupported(reason: string): AppRestartResult {
	return { ok: false, method: "unsupported", message: UNSUPPORTED_MESSAGE, reason };
}

function reportRelaunchError(detail: string): void {
	try {
		process.stderr.write(`[drone-restart] ${detail}\n`);
	} catch {
		// Best-effort stderr diagnostic only.
	}
}

function spawnDetachedRelauncher(
	spawnFn: NonNullable<RestartAppOptions["spawnImpl"]>,
	cmd: string,
	args: readonly string[],
	opts: SpawnOptions,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
	try {
		const child = spawnFn(cmd, args, opts);
		child.on?.("error", (err) => {
			reportRelaunchError(
				`relauncher spawn error (${cmd}): ${err instanceof Error ? err.message : String(err)}`,
			);
		});
		child.unref();
		return { ok: true };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		reportRelaunchError(`failed to spawn relauncher (${cmd}): ${reason}`);
		return { ok: false, reason };
	}
}

/**
 * Relaunches the packaged Drone app after a hot update. Strictly reads only the
 * trusted `DRONE_APP_EXEC_PATH` environment variable (never accepts RPC arguments).
 */
export function requestAppRestart(opts: RestartAppOptions = {}): AppRestartResult {
	const env = opts.env ?? process.env;
	const platform = opts.platform ?? process.platform;
	const parentPid = opts.parentPid ?? process.ppid;
	const rawExecPath = env.DRONE_APP_EXEC_PATH?.trim();

	if (!rawExecPath) {
		return unsupported("DRONE_APP_EXEC_PATH is not set");
	}
	if (!Number.isSafeInteger(parentPid) || parentPid <= 1) {
		return unsupported("Invalid parent process id");
	}

	const spawnFn = opts.spawnImpl ?? spawn;
	const scheduleSignal = opts.scheduleSignal ?? defaultScheduleParentSignal;

	if (platform === "darwin") {
		const appPath = resolveMacosAppBundlePath(rawExecPath);
		if (!appPath) {
			return unsupported("DRONE_APP_EXEC_PATH does not resolve to an existing .app bundle");
		}
		const spawned = spawnDetachedRelauncher(spawnFn, "/bin/sh", ["-c", MACOS_RELAUNCH_SCRIPT], {
			detached: true,
			stdio: "ignore",
			env: buildCleanRelaunchEnv(env, {
				DRONE_RELAUNCH_APP: appPath,
				DRONE_RELAUNCH_PPID: String(parentPid),
			}),
		});
		if (!spawned.ok) {
			return {
				ok: false,
				method: "unsupported",
				message: "自动重启启动器拉起失败，请手动重启应用生效",
				reason: spawned.reason,
			};
		}
		scheduleSignal(parentPid);
		return { ok: true, method: "macos-open", message: RELAUNCH_MESSAGE };
	}

	if (platform === "win32") {
		const exePath = resolveWindowsExePath(rawExecPath);
		if (!exePath) {
			return unsupported("DRONE_APP_EXEC_PATH does not point to an existing Drone.exe file");
		}
		const spawned = spawnDetachedRelauncher(
			spawnFn,
			"powershell.exe",
			["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", WINDOWS_RELAUNCH_SCRIPT],
			{
				windowsHide: true,
				detached: true,
				stdio: "ignore",
				env: buildCleanRelaunchEnv(env, {
					DRONE_RELAUNCH_EXE: exePath,
					DRONE_RELAUNCH_PPID: String(parentPid),
				}),
			},
		);
		if (!spawned.ok) {
			return {
				ok: false,
				method: "unsupported",
				message: "自动重启启动器拉起失败，请手动重启应用生效",
				reason: spawned.reason,
			};
		}
		scheduleSignal(parentPid);
		return { ok: true, method: "windows-relaunch", message: RELAUNCH_MESSAGE };
	}

	return unsupported(`Unsupported platform for app restart: ${platform}`);
}
