import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const LOGOUT_TIMEOUT_MS = 5_000;
const WIN_CMD_META_RE = /[&|<>^%!;"'`]/;
const DEFAULT_WIN_COMSPEC = "C:\\Windows\\System32\\cmd.exe";
const AUTH_CACHE_FILE_RE = /(?:auth|token|oauth|account|onboard)/iu;
const AUTH_ERROR_RE =
	/account verification is required|verify your account|SUBSCRIPTION_REQUIRED|eligibility check failed|not eligible|onboarding failed|ineligible/iu;

function hasAsciiControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function resolveSafeComSpec(env: NodeJS.ProcessEnv): string {
	const raw = env.ComSpec?.trim();
	if (!raw || hasAsciiControlChar(raw) || WIN_CMD_META_RE.test(raw)) return DEFAULT_WIN_COMSPEC;
	if (!/^[a-z]:\\.+\\cmd\.exe$/i.test(raw)) return DEFAULT_WIN_COMSPEC;
	return raw;
}

export function killAgyProcessTree(child: ChildProcess, platform: NodeJS.Platform): void {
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
	if (!child.killed) child.kill("SIGKILL");
}

export function buildAgySpawnSpec(
	agyBin: string,
	subArgs: readonly string[],
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
	stdio: ["pipe", "pipe", "pipe"] | ["ignore", "ignore", "ignore"] = ["pipe", "pipe", "pipe"],
) {
	if (!agyBin || hasAsciiControlChar(agyBin)) {
		throw new Error("Unsafe Windows command wrapper path");
	}
	const isWinCmd = platform === "win32" && /\.(?:cmd|bat)$/iu.test(agyBin);
	if (isWinCmd && WIN_CMD_META_RE.test(agyBin)) {
		throw new Error("Unsafe Windows command wrapper path");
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

export function listAgyAuthCacheFiles(cacheDir: string): string[] {
	try {
		if (!existsSync(cacheDir)) return [];
		return readdirSync(cacheDir)
			.filter((name) => AUTH_CACHE_FILE_RE.test(name) && name.endsWith(".json"))
			.map((name) => join(cacheDir, name));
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
	spawnFn?: typeof spawn;
	timeoutMs?: number;
}): Promise<void> {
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
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolveDone();
		};
		const child = (params.spawnFn ?? spawn)(spec.cmd, spec.args, spec.options);
		const timer = setTimeout(() => {
			killAgyProcessTree(child, params.platform);
			finish();
		}, params.timeoutMs ?? LOGOUT_TIMEOUT_MS);
		timer.unref?.();
		child.once("error", finish);
		child.once("close", finish);
	});
}
