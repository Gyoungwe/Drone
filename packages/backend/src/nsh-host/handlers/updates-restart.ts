import { type SpawnOptions, spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { AppRestartResult } from "../types";

const UNSUPPORTED_MESSAGE = "当前为开发模式或未检测到打包路径，请手动重启应用";
const RELAUNCH_MESSAGE = "正在重启应用以加载新版本";
const RELAUNCH_SPAWN_FAILED_MESSAGE = "自动重启启动器拉起失败，请手动重启应用生效";
const WINDOWS_EXE_RE = /(?:^|[\\/])Drone\.exe$/i;
const EXIT_SIGNAL_DELAY_MS = 150;
const MAX_PID = 0x7fffffff;

const MACOS_OPEN_MAX_ATTEMPTS = 5;
const WINDOWS_RELAUNCH_MAX_ATTEMPTS = 3;

/**
 * Builds the detached macOS relaunch shell script:
 * 1. Waits for parent PID exit while verifying process name via `ps -o comm=` to prevent PID reuse false positives.
 * 2. Waits 200ms for LaunchServices registration cleanup.
 * 3. Retries `open -n` up to 5 times (300ms-500ms backoff) to survive transient `-600` / `-10810` errors.
 */
export function buildMacosRelaunchScript(openBin = "/usr/bin/open", retryDelaySec = "0.35"): string {
	return [
		'proc_match="$DRONE_RELAUNCH_PROC_MATCH"',
		'[ -n "$proc_match" ] || proc_match="Drone"',
		"is_parent_alive() {",
		'  kill -0 "$DRONE_RELAUNCH_PPID" 2>/dev/null || return 1',
		'  comm=$(/bin/ps -p "$DRONE_RELAUNCH_PPID" -o comm= 2>/dev/null || true)',
		'  [ -n "$comm" ] || return 1',
		'  case "$comm" in',
		'    *"$proc_match"*) return 0 ;;',
		"    *) return 1 ;;",
		"  esac",
		"}",
		"i=0",
		'while [ "$i" -lt 150 ]; do',
		"  is_parent_alive || break",
		"  sleep 0.1",
		"  i=$((i + 1))",
		"done",
		"if is_parent_alive; then",
		'  echo "[drone-restart] parent PID $DRONE_RELAUNCH_PPID did not exit within 15s; aborting relaunch" >&2',
		"  exit 1",
		"fi",
		"sleep 0.2",
		"attempt=1",
		`while [ "$attempt" -le ${MACOS_OPEN_MAX_ATTEMPTS} ]; do`,
		`  if "${openBin}" -n "$DRONE_RELAUNCH_APP"; then`,
		"    exit 0",
		"  fi",
		`  if [ "$attempt" -lt ${MACOS_OPEN_MAX_ATTEMPTS} ]; then`,
		`    sleep ${retryDelaySec}`,
		"  fi",
		"  attempt=$((attempt + 1))",
		"done",
		`echo "[drone-restart] ${openBin} -n failed after ${MACOS_OPEN_MAX_ATTEMPTS} attempts for $DRONE_RELAUNCH_APP" >&2`,
		"exit 1",
	].join("\n");
}

/**
 * Builds the detached Windows PowerShell relaunch script with PID process-name verification,
 * 200ms stability wait, and up to 3 Start-Process retry attempts.
 */
export function buildWindowsRelaunchScript(): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		"$pidNum = [int]$env:DRONE_RELAUNCH_PPID",
		"if ($pidNum -le 1) { exit 1 }",
		"$procMatch = if ($env:DRONE_RELAUNCH_PROC_MATCH) { $env:DRONE_RELAUNCH_PROC_MATCH } else { 'Drone' }",
		'function Test-TargetAlive { $p = Get-Process -Id $pidNum -ErrorAction SilentlyContinue; return ($null -ne $p -and $p.ProcessName -like "*$procMatch*") }',
		"for ($i = 0; $i -lt 150; $i++) {",
		"  if (-not (Test-TargetAlive)) { break }",
		"  Start-Sleep -Milliseconds 100",
		"}",
		'if (Test-TargetAlive) { [Console]::Error.WriteLine("[drone-restart] parent PID $pidNum did not exit within 15s; aborting relaunch"); exit 1 }',
		"Start-Sleep -Milliseconds 200",
		`for ($attempt = 1; $attempt -le ${WINDOWS_RELAUNCH_MAX_ATTEMPTS}; $attempt++) {`,
		"  try { Start-Process -FilePath $env:DRONE_RELAUNCH_EXE; exit 0 } catch {",
		`    if ($attempt -ge ${WINDOWS_RELAUNCH_MAX_ATTEMPTS}) { [Console]::Error.WriteLine("[drone-restart] Start-Process failed after ${WINDOWS_RELAUNCH_MAX_ATTEMPTS} attempts: $_"); exit 1 }`,
		"    Start-Sleep -Milliseconds 350",
		"  }",
		"}",
	].join("; ");
}

const MACOS_RELAUNCH_SCRIPT = buildMacosRelaunchScript();
const WINDOWS_RELAUNCH_SCRIPT = buildWindowsRelaunchScript();

type SpawnChildLike = {
	unref(): void;
	on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
	once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

export interface RestartAppOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly parentPid?: number;
	readonly spawnImpl?: (cmd: string, args: readonly string[], opts: SpawnOptions) => SpawnChildLike;
	readonly scheduleSignal?: (parentPid: number) => void;
}

function hasAsciiControl(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function isSafeAbsolutePath(raw: string | undefined): raw is string {
	const trimmed = raw?.trim() ?? "";
	if (!trimmed || hasAsciiControl(trimmed)) return false;
	if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) return false;
	return isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed);
}

function isNonSymlinkDir(dirPath: string): boolean {
	try {
		const st = lstatSync(dirPath);
		return !st.isSymbolicLink() && st.isDirectory();
	} catch {
		return false;
	}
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
	const trimmed = rawExecPath.trim();
	if (!trimmed.startsWith("/") || trimmed.split(/[\\/]/).some((seg) => seg === "..")) return null;
	const resolvedExec = resolve(trimmed);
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
	if (!isNonSymlinkDir(macOsDir) || !isNonSymlinkDir(contentsDir) || !isNonSymlinkDir(appDir)) {
		return null;
	}
	return appDir;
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

function createCancellableParentSignal(parentPid: number): () => void {
	if (!Number.isSafeInteger(parentPid) || parentPid <= 1 || parentPid > MAX_PID) return () => undefined;
	const timer = setTimeout(() => {
		try {
			process.kill(parentPid, "SIGTERM");
		} catch {
			// Parent process may already have exited.
		}
	}, EXIT_SIGNAL_DELAY_MS);
	timer.unref();
	return () => clearTimeout(timer);
}

function unsupported(reason: string): AppRestartResult {
	return { ok: false, method: "unsupported", message: UNSUPPORTED_MESSAGE, reason };
}

function spawnFailed(reason: string): AppRestartResult {
	return { ok: false, method: "unsupported", message: RELAUNCH_SPAWN_FAILED_MESSAGE, reason };
}

function reportRelaunchError(detail: string): void {
	try {
		process.stderr.write(`[drone-restart] ${detail}\n`);
	} catch {
		// Best-effort stderr diagnostic only.
	}
}

interface ResolvedLaunchPlan {
	readonly method: "macos-open" | "windows-relaunch";
	readonly cmd: string;
	readonly args: readonly string[];
	readonly spawnOpts: SpawnOptions;
	readonly parentPid: number;
}

function resolveLaunchPlan(opts: RestartAppOptions): ResolvedLaunchPlan | AppRestartResult {
	const env = opts.env ?? process.env;
	const platform = opts.platform ?? process.platform;
	const parentPid = opts.parentPid ?? process.ppid;
	const rawExecPath = env.DRONE_APP_EXEC_PATH?.trim();

	if (!rawExecPath) return unsupported("DRONE_APP_EXEC_PATH is not set");
	if (!Number.isSafeInteger(parentPid) || parentPid <= 1 || parentPid > MAX_PID) {
		return unsupported("Invalid parent process id");
	}
	if (platform === "darwin") {
		const appPath = resolveMacosAppBundlePath(rawExecPath);
		if (!appPath) return unsupported("DRONE_APP_EXEC_PATH does not resolve to an existing .app bundle");
		return {
			method: "macos-open",
			cmd: "/bin/sh",
			args: ["-c", MACOS_RELAUNCH_SCRIPT],
			spawnOpts: {
				detached: true,
				stdio: "ignore",
				env: buildCleanRelaunchEnv(env, {
					DRONE_RELAUNCH_APP: appPath,
					DRONE_RELAUNCH_PPID: String(parentPid),
					DRONE_RELAUNCH_PROC_MATCH: basename(rawExecPath),
				}),
			},
			parentPid,
		};
	}
	if (platform === "win32") {
		const exePath = resolveWindowsExePath(rawExecPath);
		if (!exePath) return unsupported("DRONE_APP_EXEC_PATH does not point to an existing Drone.exe file");
		return {
			method: "windows-relaunch",
			cmd: "powershell.exe",
			args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", WINDOWS_RELAUNCH_SCRIPT],
			spawnOpts: {
				windowsHide: true,
				detached: true,
				stdio: "ignore",
				env: buildCleanRelaunchEnv(env, {
					DRONE_RELAUNCH_EXE: exePath,
					DRONE_RELAUNCH_PPID: String(parentPid),
					DRONE_RELAUNCH_PROC_MATCH: "Drone",
				}),
			},
			parentPid,
		};
	}
	return unsupported(`Unsupported platform for app restart: ${platform}`);
}

/**
 * Relaunches the packaged Drone app after a hot update. Strictly reads only the
 * trusted `DRONE_APP_EXEC_PATH` environment variable (never accepts RPC arguments).
 */
export function requestAppRestart(opts: RestartAppOptions = {}): AppRestartResult {
	const plan = resolveLaunchPlan(opts);
	if ("ok" in plan) return plan;
	const spawnFn = opts.spawnImpl ?? spawn;
	let cancelDefaultSignal: (() => void) | null = null;
	try {
		const child = spawnFn(plan.cmd, plan.args, plan.spawnOpts);
		child.on?.("error", (err) => {
			cancelDefaultSignal?.();
			reportRelaunchError(
				`relauncher spawn error (${plan.cmd}): ${err instanceof Error ? err.message : String(err)}`,
			);
		});
		child.unref();
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		reportRelaunchError(`failed to spawn relauncher (${plan.cmd}): ${reason}`);
		return spawnFailed(reason);
	}
	if (opts.scheduleSignal) opts.scheduleSignal(plan.parentPid);
	else cancelDefaultSignal = createCancellableParentSignal(plan.parentPid);
	return { ok: true, method: plan.method, message: RELAUNCH_MESSAGE };
}

/**
 * Async variant used by the RPC handler: awaits child `spawn` vs async `error` events
 * (e.g. `ENOENT`/`EACCES`) before signaling the parent process or returning `{ ok: true }`.
 */
export async function requestAppRestartAsync(opts: RestartAppOptions = {}): Promise<AppRestartResult> {
	const plan = resolveLaunchPlan(opts);
	if ("ok" in plan) return plan;
	const spawnFn = opts.spawnImpl ?? spawn;
	let child: SpawnChildLike;
	try {
		child = spawnFn(plan.cmd, plan.args, plan.spawnOpts);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		reportRelaunchError(`failed to spawn relauncher (${plan.cmd}): ${reason}`);
		return spawnFailed(reason);
	}
	const subscribe = child.once?.bind(child) ?? child.on?.bind(child);
	if (subscribe) {
		const outcome = await new Promise<
			{ readonly ok: true } | { readonly ok: false; readonly reason: string }
		>((res) => {
			let settled = false;
			const settle = (value: { readonly ok: true } | { readonly ok: false; readonly reason: string }) => {
				if (settled) return;
				settled = true;
				res(value);
			};
			subscribe("error", (err) => {
				const reason = err instanceof Error ? err.message : String(err);
				reportRelaunchError(`relauncher spawn error (${plan.cmd}): ${reason}`);
				settle({ ok: false, reason });
			});
			subscribe("spawn", () => settle({ ok: true }));
		});
		if (!outcome.ok) return spawnFailed(outcome.reason);
		child.on?.("error", (err) => {
			reportRelaunchError(
				`relauncher runtime error (${plan.cmd}): ${err instanceof Error ? err.message : String(err)}`,
			);
		});
	}
	child.unref();
	if (opts.scheduleSignal) opts.scheduleSignal(plan.parentPid);
	else createCancellableParentSignal(plan.parentPid);
	return { ok: true, method: plan.method, message: RELAUNCH_MESSAGE };
}
