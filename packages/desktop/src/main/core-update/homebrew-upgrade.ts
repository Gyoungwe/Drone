import { execFile as nodeExecFile } from "node:child_process";
import type { HomebrewUpgradeResult } from "@drone/shared";

export const HOMEBREW_RELEASE_URL = "https://github.com/Gyoungwe/Drone/releases/latest";

const BREW_CANDIDATES = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew", "brew"] as const;
const TAP_REPO = "Gyoungwe/drone";
const CASK_NAME = "drone";
const CASK_FULL_NAME = "Gyoungwe/drone/drone";
const MAX_ERROR_MESSAGE_LENGTH = 240;

export interface ExecFileOutput {
	readonly stdout: string;
	readonly stderr: string;
}

export type ExecFileRunner = (
	file: string,
	args: readonly string[],
	options: { readonly timeout: number; readonly env: NodeJS.ProcessEnv },
) => Promise<ExecFileOutput>;

export interface HomebrewUpgradeDeps {
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	readonly execFile?: ExecFileRunner;
}

const runtimeState: { inFlight: Promise<HomebrewUpgradeResult> | null } = { inFlight: null };

function defaultExecFile(
	file: string,
	args: readonly string[],
	options: { readonly timeout: number; readonly env: NodeJS.ProcessEnv },
): Promise<ExecFileOutput> {
	return new Promise((resolve, reject) => {
		nodeExecFile(
			file,
			[...args],
			{ timeout: options.timeout, env: options.env, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
			(error, stdout, stderr) => {
				if (error) {
					const enriched = Object.assign(error, { stdout, stderr });
					reject(enriched);
					return;
				}
				resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
			},
		);
	});
}

function buildNonInteractiveEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return {
		...baseEnv,
		NONINTERACTIVE: "1",
		HOMEBREW_NO_ENV_HINTS: "1",
	};
}

/** 脱敏并截断 Homebrew 失败输出（过滤常见凭据，限制 ≤ 240 字符） */
export function sanitizeHomebrewError(error: unknown): string {
	const parts: string[] = [];
	if (error && typeof error === "object") {
		const rec = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
		if (typeof rec.stderr === "string" && rec.stderr.trim()) parts.push(rec.stderr.trim());
		else if (typeof rec.stdout === "string" && rec.stdout.trim()) parts.push(rec.stdout.trim());
		else if (typeof rec.message === "string" && rec.message.trim()) parts.push(rec.message.trim());
	} else if (typeof error === "string" && error.trim()) {
		parts.push(error.trim());
	}

	const raw = parts.join(" ") || "未知错误";
	const redacted = raw
		.replaceAll(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]:[REDACTED]@")
		.replaceAll(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+\b/g, "[REDACTED]")
		.replaceAll(/\bgithub_pat_[A-Za-z0-9_]+\b/g, "[REDACTED]")
		.replaceAll(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
		.replaceAll(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
		.replaceAll(/\b(token|password|passwd|secret|api[_-]?key)\s*([=:])\s*\S+/gi, "$1$2[REDACTED]")
		.replaceAll(/\s+/g, " ")
		.trim();

	const prefix = "Homebrew 升级失败：";
	const maxDetail = MAX_ERROR_MESSAGE_LENGTH - prefix.length;
	const detail = redacted.length > maxDetail ? `${redacted.slice(0, maxDetail - 1)}…` : redacted;
	return `${prefix}${detail}`;
}

async function resolveBrewBinary(execFile: ExecFileRunner, env: NodeJS.ProcessEnv): Promise<string | null> {
	for (const candidate of BREW_CANDIDATES) {
		try {
			await execFile(candidate, ["--version"], { timeout: 5_000, env });
			return candidate;
		} catch {
			// Probe next candidate path.
		}
	}
	return null;
}

function isAlreadyUpToDate(output: ExecFileOutput): boolean {
	const combined = `${output.stdout}\n${output.stderr}`.trim();
	if (!combined) return true;
	if (/already\s+(?:installed|up-to-date)|up-to-date|not outdated/i.test(combined)) return true;
	if (/upgrading|was successfully upgraded|installing cask|moving app|pouring/i.test(combined)) return false;
	return true;
}

async function isCaskInstalled(
	execFile: ExecFileRunner,
	brewBin: string,
	env: NodeJS.ProcessEnv,
): Promise<boolean> {
	try {
		await execFile(brewBin, ["list", "--cask", CASK_NAME], { timeout: 10_000, env });
		return true;
	} catch {
		return false;
	}
}

async function executeHomebrewUpgrade(deps: HomebrewUpgradeDeps): Promise<HomebrewUpgradeResult> {
	const platform = deps.platform ?? process.platform;
	if (platform !== "darwin") {
		return {
			ok: false,
			updated: false,
			needsRestart: false,
			message: "Homebrew 壳体升级仅支持 macOS",
		};
	}

	const execFile = deps.execFile ?? defaultExecFile;
	const env = buildNonInteractiveEnv(deps.env ?? process.env);
	const brewBin = await resolveBrewBinary(execFile, env);
	if (!brewBin) {
		return {
			ok: false,
			updated: false,
			needsRestart: false,
			message: "未检测到 Homebrew，请先安装 Homebrew 或前往 GitHub Release 下载安装包",
			releaseUrl: HOMEBREW_RELEASE_URL,
		};
	}

	try {
		await execFile(brewBin, ["tap", TAP_REPO], { timeout: 60_000, env });
		const installed = await isCaskInstalled(execFile, brewBin, env);
		if (installed) {
			const out = await execFile(brewBin, ["upgrade", "--cask", CASK_FULL_NAME], { timeout: 180_000, env });
			if (isAlreadyUpToDate(out)) {
				return {
					ok: true,
					updated: false,
					needsRestart: false,
					message: "当前壳体已是 Homebrew 最新版本",
				};
			}
			return {
				ok: true,
				updated: true,
				needsRestart: true,
				message: "壳体已通过 Homebrew 升级完成，重启应用即可生效",
			};
		}

		await execFile(brewBin, ["install", "--cask", "--force", CASK_FULL_NAME], { timeout: 180_000, env });
		return {
			ok: true,
			updated: true,
			needsRestart: true,
			message: "已通过 Homebrew 安装最新壳体，重启应用即可生效",
		};
	} catch (error) {
		return {
			ok: false,
			updated: false,
			needsRestart: false,
			message: sanitizeHomebrewError(error),
			releaseUrl: HOMEBREW_RELEASE_URL,
		};
	}
}

/**
 * macOS 安全一键 Homebrew 壳体升级：
 * - 单飞并发合并（防止重复点击拉起多个 brew 进程）
 * - 固定参数白名单 execFile，零 shell 拼接
 * - 非交互环境（NONINTERACTIVE=1）避免终端挂起
 */
export function upgradeHomebrewShell(deps: HomebrewUpgradeDeps = {}): Promise<HomebrewUpgradeResult> {
	if (runtimeState.inFlight) return runtimeState.inFlight;
	const task = executeHomebrewUpgrade(deps).finally(() => {
		runtimeState.inFlight = null;
	});
	runtimeState.inFlight = task;
	return task;
}
