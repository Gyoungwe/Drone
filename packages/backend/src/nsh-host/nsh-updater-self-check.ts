import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { computeSha256Hex, constantTimeHexEqual, type NshHotManifest } from "./nsh-updater-crypto";

export const DEFAULT_SELF_CHECK_TIMEOUT_MS = 15_000;
const MAX_SELF_CHECK_BUFFER_BYTES = 256 * 1024;
const LOWER_SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const EXPECTED_ENTRY_NAME = "nsh-host.mjs";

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

const FALLBACK_DIR_ENV_KEYS = new Set<string>(["HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP"]);

function readSafeEnvValue(sourceEnv: NodeJS.ProcessEnv, key: string): string | undefined {
	let raw = sourceEnv[key];
	if (raw === undefined) {
		const lower = key.toLowerCase();
		for (const [k, v] of Object.entries(sourceEnv)) {
			if (k.toLowerCase() === lower) {
				raw = v;
				break;
			}
		}
	}
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0") || trimmed.includes("\r") || trimmed.includes("\n")) {
		return undefined;
	}
	return trimmed;
}

function buildCleanSelfCheckEnv(
	slotDir: string,
	expectedSha256: string,
	sourceEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
	const clean: NodeJS.ProcessEnv = {
		DRONE_NSH_PACKAGED: "1",
		DRONE_NSH_HOST_SHA256: expectedSha256,
	};
	for (const key of SAFE_SELF_CHECK_ENV_KEYS) {
		const val = readSafeEnvValue(sourceEnv, key);
		if (val) {
			clean[key] = val;
		} else if (FALLBACK_DIR_ENV_KEYS.has(key)) {
			clean[key] = slotDir;
		}
	}
	return clean;
}

function formatSelfCheckFailure(error: unknown): string {
	if (error && typeof error === "object") {
		const err = error as { killed?: unknown; code?: unknown; message?: unknown; stderr?: unknown };
		if (err.code === "ETIMEDOUT" || err.killed === true) {
			return "Hot-update slot --self-check timed out";
		}
		if (err.code === "ENOBUFS") {
			return "Hot-update slot --self-check output exceeded buffer limit";
		}
		const stderr = typeof err.stderr === "string" ? err.stderr.trim() : "";
		if (stderr) return `Hot-update slot --self-check failed: ${stderr.slice(0, 240)}`;
		if (typeof err.message === "string" && err.message.trim()) {
			return `Hot-update slot --self-check failed: ${err.message.slice(0, 240)}`;
		}
	}
	return `Hot-update slot --self-check failed: ${String(error)}`;
}

function validateSelfCheckPayload(rawStdout: string, actualSha256: string): SlotSelfCheckResult {
	const stripped = rawStdout.replace(/\r?\n$/, "");
	if (!stripped || stripped.includes("\n") || stripped.includes("\r")) {
		return { ok: false, reason: "Hot-update slot --self-check emitted unexpected multiline or empty output" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripped);
	} catch {
		return { ok: false, reason: "Hot-update slot --self-check did not emit valid JSON" };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { ok: false, reason: "Hot-update slot --self-check returned invalid payload" };
	}
	if (
		Object.hasOwn(parsed, "__proto__") ||
		Object.hasOwn(parsed, "constructor") ||
		Object.hasOwn(parsed, "prototype")
	) {
		return { ok: false, reason: "Hot-update slot --self-check payload contains forbidden keys" };
	}
	const record = parsed as Record<string, unknown>;
	if (
		!Object.hasOwn(record, "ok") ||
		record.ok !== true ||
		!Object.hasOwn(record, "mode") ||
		record.mode !== "packaged" ||
		!Object.hasOwn(record, "entrySha256") ||
		typeof record.entrySha256 !== "string" ||
		!LOWER_SHA256_HEX_RE.test(record.entrySha256) ||
		!constantTimeHexEqual(record.entrySha256, actualSha256)
	) {
		return { ok: false, reason: "Hot-update slot --self-check returned invalid payload" };
	}
	return { ok: true };
}

function statSlotEntry(
	slotDir: string,
	manifest: NshHotManifest,
):
	| { readonly status: "skip" }
	| { readonly status: "error"; readonly reason: string }
	| { readonly status: "ready"; readonly entryPath: string; readonly actualSha256: string } {
	if (manifest.entry !== undefined && manifest.entry !== EXPECTED_ENTRY_NAME) {
		return { status: "error", reason: `Invalid hot-update entry name: ${String(manifest.entry)}` };
	}
	try {
		const dirStat = lstatSync(slotDir);
		if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
			return { status: "error", reason: "Hot-update slot directory must be a non-symlink directory" };
		}
	} catch {
		return { status: "error", reason: "Unable to stat hot-update slot directory" };
	}
	const entryName = manifest.entry ?? EXPECTED_ENTRY_NAME;
	const entryPath = join(slotDir, entryName);
	let entryStat: ReturnType<typeof lstatSync>;
	try {
		entryStat = lstatSync(entryPath);
	} catch (error) {
		const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
		if (code === "ENOENT" && !manifest.entry && !manifest.entrySha256) return { status: "skip" };
		return {
			status: "error",
			reason:
				code === "ENOENT"
					? `Hot-update slot missing declared entry: ${entryName}`
					: `Unable to stat hot-update entry: ${entryName}`,
		};
	}
	if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
		return { status: "error", reason: `Hot-update entry must be a regular non-symlink file: ${entryName}` };
	}
	const actualSha256 = computeSha256Hex(readFileSync(entryPath));
	if (manifest.entrySha256 !== undefined) {
		if (
			typeof manifest.entrySha256 !== "string" ||
			!LOWER_SHA256_HEX_RE.test(manifest.entrySha256) ||
			!constantTimeHexEqual(actualSha256, manifest.entrySha256)
		) {
			return { status: "error", reason: "Hot-update entry SHA-256 mismatch against signed manifest" };
		}
	}
	return { status: "ready", entryPath, actualSha256 };
}

/**
 * Verifies a newly extracted hot-update slot by invoking
 * `node --disable-sigusr1 <slotDir>/nsh-host.mjs --self-check` with a strict
 * allowlisted environment (no `NODE_OPTIONS`, `NODE_PATH`, `LD_*`, `DYLD_*`, etc.)
 * and forced `SIGKILL` timeout before switching `state.json`.
 */
export function runSlotSelfCheck(
	slotDir: string,
	manifest: NshHotManifest,
	sourceEnv: NodeJS.ProcessEnv = process.env,
	timeoutMs = DEFAULT_SELF_CHECK_TIMEOUT_MS,
): SlotSelfCheckResult {
	const entry = statSlotEntry(slotDir, manifest);
	if (entry.status === "skip") return { ok: true };
	if (entry.status === "error") return { ok: false, reason: entry.reason };

	const effectiveTimeoutMs =
		Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_SELF_CHECK_TIMEOUT_MS;
	let rawOutput: string;
	try {
		rawOutput = execFileSync(process.execPath, ["--disable-sigusr1", entry.entryPath, "--self-check"], {
			cwd: slotDir,
			env: buildCleanSelfCheckEnv(slotDir, entry.actualSha256, sourceEnv),
			timeout: effectiveTimeoutMs,
			killSignal: "SIGKILL",
			maxBuffer: MAX_SELF_CHECK_BUFFER_BYTES,
			windowsHide: true,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (error) {
		return { ok: false, reason: formatSelfCheckFailure(error) };
	}
	return validateSelfCheckPayload(rawOutput, entry.actualSha256);
}
