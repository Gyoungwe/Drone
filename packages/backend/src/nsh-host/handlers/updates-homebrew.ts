import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { promisify } from "node:util";
import { compareSemver } from "../nsh-updater";
import {
	type HotSlotsState,
	readHotSlotsState,
	resolveHotSlotsDir,
	writeHotSlotsStateAtomic,
} from "../nsh-updater-slots";
import { CLEARED_OBSOLETE_SLOT, removeStateStagedNshPackage } from "../nsh-updater-state-io";
import { type HomebrewUpgradeResult, type NshHostContext, NshHostError } from "../types";
import {
	buildUpdateStatus,
	detectInstallMethod,
	emitUpdateProgress,
	findHomebrewBinary,
	resolveShellVersion,
	type UpdateHandlerOptions,
} from "./updates-env";
import {
	buildTrustedReleaseUrls,
	isColdCheckSatisfiedByShell,
	TRUSTED_RELEASES_LATEST_URL,
} from "./updates-policy";

const execFileAsync = promisify(execFile);

export const HOMEBREW_UPDATE_ARGS = ["update"] as const;
export const HOMEBREW_UPGRADE_ARGS = ["upgrade", "--cask", "gyoungwe/drone/drone"] as const;
export const HOMEBREW_LIST_VERSIONS_ARGS = ["list", "--cask", "--versions", "gyoungwe/drone/drone"] as const;

const TIMEOUTS_MS = { update: 120_000, upgrade: 180_000, list: 15_000 } as const;
const MAX_BUFFER = 4 * 1024 * 1024;
const MAX_VERSION_LEN = 64;
const MAX_PLIST_BYTES = 256 * 1024;
const DEFAULT_PLIST = "/Applications/Drone.app/Contents/Info.plist";
const BREW_CASK_TOKENS = new Set(["drone", "gyoungwe/drone/drone"]);
const STRICT_SEMVER_TOKEN_RE =
	/^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?)(?:\+(?:[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const PLIST_VER_RE = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/;

export interface HomebrewExecOutput {
	readonly stdout: string;
	readonly stderr: string;
}

export type HomebrewExecFileFn = (
	file: string,
	args: readonly string[],
	options: { readonly timeout: number; readonly maxBuffer: number; readonly env: NodeJS.ProcessEnv },
) => Promise<HomebrewExecOutput>;

interface StepResult extends HomebrewExecOutput {
	readonly ok: boolean;
	readonly exitCode: number;
}

const defaultExecFile: HomebrewExecFileFn = async (file, args, options) => {
	const result = await execFileAsync(file, [...args], options);
	return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
};

function parseStrictSemver(raw: string | null | undefined): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > MAX_VERSION_LEN) return null;
	const match = STRICT_SEMVER_TOKEN_RE.exec(trimmed);
	return match?.[1] ?? null;
}

function pickMaxSemver(tokens: readonly (string | null | undefined)[]): string | null {
	let best: string | null = null;
	for (const token of tokens) {
		const candidate = parseStrictSemver(token);
		if (!candidate) continue;
		if (best === null || compareSemver(candidate, best) > 0) best = candidate;
	}
	return best;
}

function parseBrewListVersions(stdout: string): string | null {
	const versionTokens: string[] = [];
	for (const rawLine of stdout.split(/\r?\n/)) {
		const parts = rawLine.trim().split(/\s+/);
		if (parts.length < 2) continue;
		const cask = parts[0]?.toLowerCase();
		if (!cask || !BREW_CASK_TOKENS.has(cask)) continue;
		versionTokens.push(...parts.slice(1));
	}
	return pickMaxSemver(versionTokens);
}

function readPlistVersion(plistPath: string): string | null {
	try {
		const st = statSync(plistPath);
		if (!st.isFile() || st.size > MAX_PLIST_BYTES) return null;
		const m = PLIST_VER_RE.exec(readFileSync(plistPath, "utf8"));
		return m?.[1] ? parseStrictSemver(m[1]) : null;
	} catch {
		return null;
	}
}

async function runBrewStep(
	execImpl: HomebrewExecFileFn,
	brewBin: string,
	args: readonly string[],
	timeout: number,
	env: NodeJS.ProcessEnv,
): Promise<StepResult> {
	try {
		const res = await execImpl(brewBin, args, { timeout, maxBuffer: MAX_BUFFER, env });
		return { ok: true, stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? ""), exitCode: 0 };
	} catch (error) {
		const err = error as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown };
		const rawStderr = String(err.stderr ?? "");
		const fallbackMsg = typeof err.message === "string" ? err.message : "";
		return {
			ok: false,
			stdout: String(err.stdout ?? ""),
			stderr: rawStderr.trim() ? rawStderr : fallbackMsg,
			exitCode: typeof err.code === "number" && err.code !== 0 ? err.code : 1,
		};
	}
}

async function detectInstalledAfter(
	execImpl: HomebrewExecFileFn,
	brewBin: string,
	upgradeEnv: NodeJS.ProcessEnv,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): Promise<string | null> {
	const listRes = await runBrewStep(
		execImpl,
		brewBin,
		HOMEBREW_LIST_VERSIONS_ARGS,
		TIMEOUTS_MS.list,
		upgradeEnv,
	);
	const fromBrew = listRes.ok ? parseBrewListVersions(listRes.stdout) : null;
	if (fromBrew) return fromBrew;
	if (opts.appInfoPlistPath) return readPlistVersion(opts.appInfoPlistPath);
	if (platform === "darwin" && !opts.execFileImpl && !env.DRONE_HOMEBREW_TEST_BIN) {
		return readPlistVersion(DEFAULT_PLIST);
	}
	return null;
}

function combineLogs(upd: StepResult, upg: StepResult): HomebrewExecOutput {
	const join = (a: string, b: string) =>
		[a.trim() ? `[brew update]\n${a.trimEnd()}` : "", b.trim() ? `[brew upgrade]\n${b.trimEnd()}` : ""]
			.filter(Boolean)
			.join("\n");
	return { stdout: join(upd.stdout, upg.stdout), stderr: join(upd.stderr, upg.stderr) };
}

function clearHomebrewUpgradeFlag(
	slotsDir: string,
	installedVersion: string | null | undefined,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): HotSlotsState {
	const prev = readHotSlotsState(slotsDir);
	let obsoleteSlot = false;
	if (installedVersion && prev.activeSlot) {
		if (!prev.activeVersion) {
			obsoleteSlot = true;
		} else {
			try {
				const cmp = compareSemver(prev.activeVersion, installedVersion);
				obsoleteSlot = cmp < 0 || ((prev.channel ?? "stable") !== "rolling" && cmp === 0);
			} catch {
				obsoleteSlot = true;
			}
		}
	}
	if (!prev.lastCheckResult && !obsoleteSlot) return prev;
	if (obsoleteSlot) removeStateStagedNshPackage(prev, env, platform);
	const coldSatisfied = isColdCheckSatisfiedByShell(prev.lastCheckResult, installedVersion ?? undefined);
	const next: HotSlotsState = {
		...prev,
		...(obsoleteSlot ? CLEARED_OBSOLETE_SLOT : {}),
		...(prev.lastCheckResult
			? {
					lastCheckResult: {
						...prev.lastCheckResult,
						homebrewUpgradeAvailable: false,
						...(coldSatisfied ? { shellUpgradeRequired: false } : {}),
						updateAvailable: prev.lastCheckResult.hotUpdateAvailable,
					},
				}
			: {}),
	};
	writeHotSlotsStateAtomic(slotsDir, next);
	return next;
}

function notSyncedReason(
	updateFailed: boolean,
	target: string | null,
	installed: string,
	url: string,
): string {
	const prefix = target
		? updateFailed
			? `Homebrew 刷新软件源失败，未能升级到 v${target}`
			: `Homebrew Tap 尚未同步到 v${target}`
		: updateFailed
			? "Homebrew 刷新软件源失败，版本未更新"
			: "Homebrew 未执行升级，Tap 可能尚未同步最新发版";
	return `${prefix}（当前已安装 v${installed}），可稍后重试或直接下载安装包：${url}`;
}

function unverifiableReason(updateFailed: boolean, prevVer: string, url: string): string {
	const prefix = updateFailed
		? "Homebrew 刷新软件源失败，且无法核验升级后的客户端版本"
		: "无法核验升级后的客户端版本";
	return `${prefix}（当前运行 v${prevVer}），请稍后重试或直接下载安装包：${url}`;
}

function requireBrewBinary(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
	if (detectInstallMethod(env, platform) !== "homebrew-cask") {
		throw new NshHostError(
			"HOMEBREW_UNAVAILABLE",
			"Homebrew Cask upgrade is only available for homebrew-cask installations",
		);
	}
	const brewBin = findHomebrewBinary(env, platform);
	if (!brewBin) {
		throw new NshHostError("HOMEBREW_UNAVAILABLE", "Homebrew is only available on macOS with brew installed");
	}
	return brewBin;
}

export async function runHomebrewUpgrade(
	ctx: NshHostContext,
	opts: UpdateHandlerOptions,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): Promise<HomebrewUpgradeResult> {
	const brewBin = requireBrewBinary(env, platform);
	const execImpl = opts.execFileImpl ?? defaultExecFile;
	const slotsDir = resolveHotSlotsDir(ctx.agentDir, env);
	const prevVer = resolveShellVersion(opts, env);
	const lastCheck = readHotSlotsState(slotsDir).lastCheckResult;
	const targetVer = pickMaxSemver([lastCheck?.latestVersion, lastCheck?.minShellVersion]);
	const needsAdvance = targetVer !== null && compareSemver(targetVer, prevVer) > 0;
	const releaseUrl =
		needsAdvance && targetVer
			? buildTrustedReleaseUrls(targetVer, platform).releaseUrl
			: TRUSTED_RELEASES_LATEST_URL;
	const updateEnv: NodeJS.ProcessEnv = { ...env };
	delete updateEnv.HOMEBREW_NO_AUTO_UPDATE;
	const upgradeEnv: NodeJS.ProcessEnv = { ...env, HOMEBREW_NO_AUTO_UPDATE: "1" };

	emitUpdateProgress(ctx, "checking", 15, "正在刷新 Homebrew Tap (brew update)...");
	const upd = await runBrewStep(execImpl, brewBin, HOMEBREW_UPDATE_ARGS, TIMEOUTS_MS.update, updateEnv);
	emitUpdateProgress(ctx, "downloading", 45, "正在执行 brew upgrade --cask gyoungwe/drone/drone...");
	const upg = await runBrewStep(execImpl, brewBin, HOMEBREW_UPGRADE_ARGS, TIMEOUTS_MS.upgrade, upgradeEnv);
	const base = {
		command: [brewBin, ...HOMEBREW_UPGRADE_ARGS] as const,
		...combineLogs(upd, upg),
		...(targetVer ? { targetVersion: targetVer } : {}),
		releaseUrl,
	};
	const fail = (exitCode: number, reason: string, installedVersion: string, tapNotSynced: boolean) => {
		const status = buildUpdateStatus(prevVer, readHotSlotsState(slotsDir), env, platform);
		emitUpdateProgress(ctx, "error", 100, reason);
		return { ok: false, ...base, exitCode, status, reason, installedVersion, tapNotSynced };
	};

	if (!upg.ok) {
		const msg = upd.ok
			? `Homebrew 升级失败，请稍后重试或直接下载安装包：${releaseUrl}`
			: `Homebrew 刷新软件源及升级失败，请检查网络后重试或直接下载安装包：${releaseUrl}`;
		return fail(upg.exitCode, msg, prevVer, false);
	}

	emitUpdateProgress(ctx, "verifying", 85, "正在核验已安装的客户端版本...");
	const installed = await detectInstalledAfter(execImpl, brewBin, upgradeEnv, opts, env, platform);
	const failExit = upd.ok ? 0 : upd.exitCode;
	if (installed === null) {
		return fail(failExit, unverifiableReason(!upd.ok, prevVer, releaseUrl), prevVer, false);
	}
	const reached =
		compareSemver(installed, prevVer) > 0 && (!needsAdvance || compareSemver(installed, targetVer) >= 0);
	if (!reached) {
		return fail(
			failExit,
			notSyncedReason(!upd.ok, needsAdvance ? targetVer : null, installed, releaseUrl),
			installed,
			true,
		);
	}

	const status = buildUpdateStatus(
		prevVer,
		clearHomebrewUpgradeFlag(slotsDir, installed, env, platform),
		env,
		platform,
	);
	emitUpdateProgress(ctx, "done", 100, `Homebrew 升级完成（v${installed}）`, installed);
	return { ok: true, ...base, exitCode: 0, status, installedVersion: installed, tapNotSynced: false };
}
