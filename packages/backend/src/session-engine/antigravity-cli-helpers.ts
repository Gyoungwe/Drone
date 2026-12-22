import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmodSync, lstatSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const LOGOUT_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 1_000;
const WIN_CMD_META_RE = /[&|<>^%!;"'`]/;
const DEFAULT_WIN_COMSPEC = "C:\\Windows\\System32\\cmd.exe";
const AUTH_CACHE_FILE_RE = /(?:auth|token|oauth|account|onboard)/iu;
const AUTH_ERROR_RE =
	/account verification is required|verify your account|SUBSCRIPTION_REQUIRED|eligibility check failed|not eligible|onboarding failed|ineligible/iu;

export function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true;
	}
	return false;
}

function resolveSafeComSpec(env: NodeJS.ProcessEnv): string {
	const raw = env.ComSpec?.trim();
	if (!raw || hasControlChar(raw) || WIN_CMD_META_RE.test(raw)) return DEFAULT_WIN_COMSPEC;
	if (!/^[a-z]:\\.+\\cmd\.exe$/i.test(raw)) return DEFAULT_WIN_COMSPEC;
	return raw;
}

function isChildExited(child: ChildProcess): boolean {
	return typeof child.exitCode === "number" || typeof child.signalCode === "string";
}

export function killAgyProcessTree(
	child: ChildProcess,
	platform: NodeJS.Platform,
	graceMs = KILL_GRACE_MS,
): void {
	if (isChildExited(child)) return;
	if (platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
		try {
			execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
			return;
		} catch {
			// Fall back to direct kill if taskkill fails or process already exited.
		}
	}
	if (child.killed) return;
	let exited = false;
	let grace: ReturnType<typeof setTimeout> | undefined;
	const onExited = () => {
		exited = true;
		if (grace) clearTimeout(grace);
		child.off("exit", onExited);
		child.off("close", onExited);
	};
	child.once("exit", onExited);
	child.once("close", onExited);
	try {
		child.kill("SIGTERM");
	} catch {
		onExited();
		return;
	}
	if (exited || isChildExited(child)) {
		onExited();
		return;
	}
	grace = setTimeout(() => {
		onExited();
		if (isChildExited(child)) return;
		try {
			child.kill("SIGKILL");
		} catch {
			// Process already exited.
		}
	}, graceMs);
	grace.unref?.();
}

export function buildAgySpawnSpec(
	agyBin: string,
	subArgs: readonly string[],
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
	stdio: ["pipe", "pipe", "pipe"] | ["ignore", "ignore", "ignore"] = ["pipe", "pipe", "pipe"],
) {
	if (!agyBin || hasControlChar(agyBin)) {
		throw new Error("Unsafe Windows command wrapper path");
	}
	const isWinCmd = platform === "win32" && /\.(?:cmd|bat)$/iu.test(agyBin);
	if (isWinCmd && WIN_CMD_META_RE.test(agyBin)) {
		throw new Error("Unsafe Windows command wrapper path");
	}
	for (const arg of subArgs) {
		if (!arg || hasControlChar(arg) || (isWinCmd && (/\s/u.test(arg) || WIN_CMD_META_RE.test(arg)))) {
			throw new Error("Unsafe agy command argument");
		}
	}
	return {
		cmd: isWinCmd ? resolveSafeComSpec(env) : agyBin,
		args: isWinCmd ? ["/d", "/s", "/c", `"${agyBin}" ${subArgs.join(" ")}`] : [...subArgs],
		options: {
			env,
			stdio,
			...(platform === "win32" ? { windowsHide: true } : {}),
			...(isWinCmd ? { windowsVerbatimArguments: true } : {}),
		},
	};
}

/** Verify `dirPath` stays within `rootDir` and neither `rootDir` nor any existing ancestor/component is a symlink. */
export function assertSafeIsolatedDir(rootDir: string, dirPath: string): "ok" | "missing" {
	const resolvedRoot = resolve(rootDir);
	const resolvedDir = resolve(dirPath);
	const rel = relative(resolvedRoot, resolvedDir);
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
		throw new Error("Path escapes isolated Antigravity directory");
	}
	const inspectDir = (candidate: string): "dir" | "missing" => {
		try {
			const info = lstatSync(candidate);
			if (info.isSymbolicLink() || !info.isDirectory()) {
				throw new Error("Refusing to traverse symlink outside isolated Antigravity directory");
			}
			return "dir";
		} catch (error) {
			if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return "missing";
			throw error;
		}
	};
	if (inspectDir(resolvedRoot) === "missing") return "missing";
	if (!rel) return "ok";
	let cur = resolvedRoot;
	for (const seg of rel.split(/[\\/]/u)) {
		if (!seg || seg === ".") continue;
		cur = join(cur, seg);
		if (inspectDir(cur) === "missing") return "missing";
	}
	return "ok";
}

export async function safeUnlinkIsolatedFile(rootDir: string, filePath: string): Promise<void> {
	if (assertSafeIsolatedDir(rootDir, dirname(filePath)) === "missing") return;
	try {
		const info = lstatSync(filePath);
		if (info.isDirectory()) return;
	} catch (error) {
		if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return;
		throw error;
	}
	await rm(filePath, { force: true });
}

export function chmodIsolatedRegularFiles(files: readonly string[]): void {
	for (const file of files) {
		try {
			const info = lstatSync(file);
			if (info.isFile() && !info.isSymbolicLink()) chmodSync(file, 0o600);
		} catch {
			// Skip absent or inaccessible token files.
		}
	}
}

export function awaitLoginChild(
	spawned: ChildProcess,
	controller: AbortController,
	onSettled: () => void,
): Promise<number | null> {
	return new Promise<number | null>((resolveCode, rejectCode) => {
		const onExit = () => {
			if (controller.signal.aborted) {
				spawned.stdout?.destroy();
				spawned.stderr?.destroy();
			}
		};
		spawned.once("exit", onExit);
		spawned.once("error", (err) => {
			onSettled();
			spawned.off("exit", onExit);
			rejectCode(err);
		});
		spawned.once("close", (code) => {
			onSettled();
			spawned.off("exit", onExit);
			resolveCode(code);
		});
	});
}

export function listAgyAuthCacheFiles(cacheDir: string, rootDir?: string): string[] {
	if (rootDir) {
		if (assertSafeIsolatedDir(rootDir, cacheDir) === "missing") return [];
	} else {
		try {
			const info = lstatSync(cacheDir);
			if (info.isSymbolicLink() || !info.isDirectory()) return [];
		} catch {
			return [];
		}
	}
	try {
		return readdirSync(cacheDir, { withFileTypes: true })
			.filter(
				(entry) =>
					(entry.isFile() || entry.isSymbolicLink()) &&
					AUTH_CACHE_FILE_RE.test(entry.name) &&
					entry.name.endsWith(".json"),
			)
			.map((entry) => join(cacheDir, entry.name));
	} catch {
		return [];
	}
}

export function isAntigravityAuthErrorOutput(output: string): boolean {
	return AUTH_ERROR_RE.test(output);
}

/** Map `agy login` / `agy models` diagnostics to clear user-facing errors without leaking tokens. */
export function formatAntigravityCliLoginError(output: string): string {
	if (/account verification is required|verify your account/iu.test(output)) {
		return "该 Google 账号需要完成安全验证后才能使用 Antigravity（Account verification is required），请在浏览器完成验证后重试。";
	}
	if (output.includes("SUBSCRIPTION_REQUIRED")) {
		return "当前 Google 账号未开通可用的 Antigravity 订阅，请更换账号重试。";
	}
	if (/eligibility check failed|not eligible|onboarding failed|ineligible/iu.test(output)) {
		return "该 Google 账号暂不支持使用 Antigravity（Eligibility check failed / Onboarding 未通过），请换用其他账号登录。";
	}
	if (/invalid_grant/iu.test(output)) {
		return "Google 未接受该授权码（可能已过期或重复使用），请重新点击登录获取新链接。";
	}
	if (/access_denied|denied access|cancelled/iu.test(output)) {
		return "Google 授权未获批准或已取消，请重新登录。";
	}
	return "Google Antigravity 登录未完成，请重试。";
}

export async function runBestEffortAgyLogout(params: {
	agyBin: string;
	env: NodeJS.ProcessEnv;
	platform: NodeJS.Platform;
	signal?: AbortSignal;
	spawnFn?: typeof spawn;
	timeoutMs?: number;
}): Promise<void> {
	if (params.signal?.aborted) return;
	let spec: ReturnType<typeof buildAgySpawnSpec>;
	try {
		spec = buildAgySpawnSpec(params.agyBin, ["logout"], params.platform, params.env, [
			"ignore",
			"ignore",
			"ignore",
		]);
	} catch {
		return;
	}
	await new Promise<void>((resolveDone) => {
		let settled = false;
		let child: ChildProcess;
		try {
			child = (params.spawnFn ?? spawn)(spec.cmd, spec.args, spec.options);
		} catch {
			resolveDone();
			return;
		}
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			params.signal?.removeEventListener("abort", onAbort);
			child.off("error", finish);
			child.off("close", finish);
			resolveDone();
		};
		const onAbort = () => {
			killAgyProcessTree(child, params.platform);
			finish();
		};
		const timer = setTimeout(onAbort, params.timeoutMs ?? LOGOUT_TIMEOUT_MS);
		timer.unref?.();
		params.signal?.addEventListener("abort", onAbort, { once: true });
		child.once("error", finish);
		child.once("close", finish);
	});
}
