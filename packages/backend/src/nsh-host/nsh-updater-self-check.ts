import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { computeSha256Hex, constantTimeHexEqual, type NshHotManifest } from "./nsh-updater-crypto";

export const DEFAULT_SELF_CHECK_TIMEOUT_MS = 15_000;

export type SlotSelfCheckResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export type SlotSelfCheckFn = (slotDir: string, manifest: NshHotManifest) => SlotSelfCheckResult;

const SAFE_SELF_CHECK_ENV_KEYS = [
	"HOME",
	"USERPROFILE",
	"SystemRoot",
	"ComSpec",
	"TMPDIR",
	"TEMP",
	"TMP",
] as const;

function buildCleanSelfCheckEnv(
	slotDir: string,
	expectedSha256: string,
	sourceEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const clean: NodeJS.ProcessEnv = {
		HOME: sourceEnv.HOME ?? slotDir,
		USERPROFILE: sourceEnv.USERPROFILE ?? slotDir,
		TMPDIR: sourceEnv.TMPDIR ?? slotDir,
		TEMP: sourceEnv.TEMP ?? slotDir,
		TMP: sourceEnv.TMP ?? slotDir,
		DRONE_NSH_PACKAGED: "1",
		DRONE_NSH_HOST_SHA256: expectedSha256,
	};
	for (const key of SAFE_SELF_CHECK_ENV_KEYS) {
		const val = sourceEnv[key];
		if (val) clean[key] = val;
	}
	return clean;
}

function formatSelfCheckFailure(error: unknown): string {
	if (error && typeof error === "object") {
		const err = error as { killed?: unknown; code?: unknown; message?: unknown; stderr?: unknown };
		if (err.killed === true || err.code === "ETIMEDOUT") {
			return "Hot-update slot --self-check timed out";
		}
		const stderr = typeof err.stderr === "string" ? err.stderr.trim() : "";
		if (stderr) return `Hot-update slot --self-check failed: ${stderr.slice(0, 240)}`;
		if (typeof err.message === "string" && err.message.trim()) {
			return `Hot-update slot --self-check failed: ${err.message.slice(0, 240)}`;
		}
	}
	return `Hot-update slot --self-check failed: ${String(error)}`;
}

/**
 * Verifies a newly extracted hot-update slot by invoking
 * `node --disable-sigusr1 <slotDir>/nsh-host.mjs --self-check` with a strict
 * clean environment (no `NODE_OPTIONS`) and timeout before switching `state.json`.
 */
export function runSlotSelfCheck(
	slotDir: string,
	manifest: NshHotManifest,
	sourceEnv: NodeJS.ProcessEnv = process.env,
	timeoutMs = DEFAULT_SELF_CHECK_TIMEOUT_MS,
): SlotSelfCheckResult {
	const entryName = manifest.entry ?? "nsh-host.mjs";
	const entryPath = join(slotDir, entryName);
	if (!existsSync(entryPath)) {
		if (manifest.entry) {
			return { ok: false, reason: `Hot-update slot missing declared entry: ${entryName}` };
		}
		return { ok: true };
	}
	let entryStat: ReturnType<typeof lstatSync>;
	try {
		entryStat = lstatSync(entryPath);
	} catch {
		return { ok: false, reason: `Unable to stat hot-update entry: ${entryName}` };
	}
	if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
		return { ok: false, reason: `Hot-update entry must be a regular non-symlink file: ${entryName}` };
	}
	const actualSha256 = computeSha256Hex(readFileSync(entryPath));
	if (manifest.entrySha256 && !constantTimeHexEqual(actualSha256, manifest.entrySha256)) {
		return { ok: false, reason: "Hot-update entry SHA-256 mismatch against signed manifest" };
	}
	let rawOutput: string;
	try {
		rawOutput = execFileSync(process.execPath, ["--disable-sigusr1", entryPath, "--self-check"], {
			cwd: slotDir,
			env: buildCleanSelfCheckEnv(slotDir, actualSha256, sourceEnv),
			timeout: timeoutMs,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	} catch (error) {
		return { ok: false, reason: formatSelfCheckFailure(error) };
	}
	try {
		const parsed = JSON.parse(rawOutput) as Record<string, unknown>;
		if (
			parsed.ok !== true ||
			parsed.mode !== "packaged" ||
			typeof parsed.entrySha256 !== "string" ||
			!constantTimeHexEqual(parsed.entrySha256, actualSha256)
		) {
			return { ok: false, reason: "Hot-update slot --self-check returned invalid payload" };
		}
		return { ok: true };
	} catch {
		return { ok: false, reason: "Hot-update slot --self-check did not emit valid JSON" };
	}
}
