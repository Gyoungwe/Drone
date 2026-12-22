import { randomBytes } from "node:crypto";
import {
	accessSync,
	chmodSync,
	cpSync,
	existsSync,
	constants as fsConstants,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
	computeSha256Hex,
	constantTimeHexEqual,
	type NshHotManifestUiBundle,
	verifyTarballBuffer,
} from "./nsh-updater-crypto";
import { extractHotTarGzSafe } from "./nsh-updater-tar";

const UI_BACKUP_SUBDIR = "ui-backup";
const UI_STAGING_SUBDIR = "ui-staging";
const REQUIRED_UI_FILES = ["bundle.nshc", "app.json", "capabilities.json"] as const;
const SAFE_SLOT_RE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;

export interface UiHotSwapParams {
	readonly slotsDir: string;
	readonly slotId: string;
	readonly uiBundle: NshHotManifestUiBundle;
	readonly uiTarballBytes: Uint8Array;
	readonly env?: NodeJS.ProcessEnv;
}

export type UiHotSwapResult =
	| {
			readonly applied: true;
			readonly targetDir: string;
			readonly backupDir: string;
			readonly bundleSha256: string;
	  }
	| {
			readonly applied: false;
			readonly skippedReason: string;
	  };

export interface UiRestoreOptions {
	readonly allowedBackupRoot?: string;
	readonly expectedTargetDir?: string;
}

export type UiRestoreResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

function isRegularNonSymlinkFile(filePath: string): boolean {
	try {
		const st = lstatSync(filePath);
		return !st.isSymbolicLink() && st.isFile();
	} catch {
		return false;
	}
}

function isRegularNonSymlinkDir(dirPath: string): boolean {
	try {
		const st = lstatSync(dirPath);
		return !st.isSymbolicLink() && st.isDirectory();
	} catch {
		return false;
	}
}

function hasNoSymlinksRecursive(dirPath: string): boolean {
	try {
		const rootSt = lstatSync(dirPath);
		if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return false;
		for (const entry of readdirSync(dirPath)) {
			const full = join(dirPath, entry);
			const st = lstatSync(full);
			if (st.isSymbolicLink()) return false;
			if (st.isDirectory()) {
				if (!hasNoSymlinksRecursive(full)) return false;
			} else if (!st.isFile()) {
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

function isStrictSubdirOf(childPath: string, rootPath: string): boolean {
	try {
		if (!isRegularNonSymlinkDir(rootPath) || !isRegularNonSymlinkDir(childPath)) return false;
		const realRoot = realpathSync(rootPath);
		const realChild = realpathSync(childPath);
		return realChild !== realRoot && realChild.startsWith(`${realRoot}${sep}`);
	} catch {
		return false;
	}
}

function isDirWritable(dirPath: string): boolean {
	try {
		accessSync(dirPath, fsConstants.W_OK);
		const probe = join(dirPath, `.drone-ui-probe-${randomBytes(4).toString("hex")}`);
		writeFileSync(probe, "", { flag: "wx", mode: 0o600 });
		rmSync(probe, { force: true });
		return true;
	} catch {
		return false;
	}
}

export function resolveWritableUiTargetDir(
	env: NodeJS.ProcessEnv = process.env,
): { readonly ok: true; readonly targetDir: string } | { readonly ok: false; readonly reason: string } {
	const raw = env.DRONE_NSH_UI_DIR?.trim();
	if (!raw || !isAbsolute(raw) || raw.includes("\0")) {
		return { ok: false, reason: "DRONE_NSH_UI_DIR is not configured" };
	}
	const targetDir = resolve(raw);
	if (!isRegularNonSymlinkDir(targetDir)) {
		return { ok: false, reason: "UI target directory is missing or is a symlink" };
	}
	if (!isRegularNonSymlinkFile(join(targetDir, "bundle.nshc"))) {
		return { ok: false, reason: "UI target directory does not contain regular bundle.nshc" };
	}
	if (!isDirWritable(targetDir)) {
		return { ok: false, reason: "UI target directory is not writable" };
	}
	return { ok: true, targetDir };
}

function verifyStagedUiTree(stagingDir: string, expectedBundleSha256: string): void {
	for (const required of REQUIRED_UI_FILES) {
		const fullPath = join(stagingDir, required);
		if (!isRegularNonSymlinkFile(fullPath)) {
			throw new Error(`UI bundle missing required regular file: ${required}`);
		}
	}
	const actualSha = computeSha256Hex(readFileSync(join(stagingDir, "bundle.nshc")));
	if (!constantTimeHexEqual(actualSha, expectedBundleSha256)) {
		throw new Error("UI bundle.nshc SHA-256 mismatch against signed manifest");
	}
}

function createAtomicBackup(sourceDir: string, backupDir: string): void {
	mkdirSync(dirname(backupDir), { recursive: true, mode: 0o700 });
	const tmpBackup = `${backupDir}.tmp-${randomBytes(4).toString("hex")}`;
	rmSync(tmpBackup, { recursive: true, force: true });
	cpSync(sourceDir, tmpBackup, { recursive: true, dereference: false });
	rmSync(backupDir, { recursive: true, force: true });
	renameSync(tmpBackup, backupDir);
}

function replaceDirContentsInPlace(sourceDir: string, targetDir: string): void {
	for (const entry of readdirSync(targetDir)) {
		rmSync(join(targetDir, entry), { recursive: true, force: true });
	}
	for (const entry of readdirSync(sourceDir)) {
		cpSync(join(sourceDir, entry), join(targetDir, entry), { recursive: true, dereference: false });
	}
}

function normalizeAppBundlePermissions(rootDir: string, platform: NodeJS.Platform = process.platform): void {
	if (platform === "win32") return;
	const rootSt = lstatSync(rootDir);
	if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return;
	chmodSync(rootDir, 0o755);
	for (const entry of readdirSync(rootDir)) {
		const full = join(rootDir, entry);
		const st = lstatSync(full);
		if (st.isSymbolicLink()) continue;
		if (st.isDirectory()) {
			normalizeAppBundlePermissions(full, platform);
		} else if (st.isFile()) {
			chmodSync(full, 0o644);
		}
	}
}

function wrapLockedRenameError(error: unknown, targetDir: string): unknown {
	const err = error as { code?: unknown; message?: unknown };
	const code = typeof err?.code === "string" ? err.code : null;
	if (code === "EBUSY" || code === "EPERM" || code === "EACCES") {
		const detail = typeof err.message === "string" ? err.message : String(error);
		return Object.assign(
			new Error(`UI directory swap blocked by file lock (${code}) at ${targetDir}: ${detail}`),
			{
				code,
				cause: error,
			},
		);
	}
	return error;
}

function swapDirectoryAtomic(sourceDir: string, targetDir: string, backupDir: string): void {
	const parentDir = dirname(targetDir);
	const canSwapInParent = isRegularNonSymlinkDir(parentDir) && isDirWritable(parentDir);
	if (canSwapInParent) {
		const rand = randomBytes(4).toString("hex");
		const siblingNext = join(parentDir, `.nsh-ui-next-${rand}`);
		const siblingPrev = join(parentDir, `.nsh-ui-prev-${rand}`);
		let movedPrev = false;
		let movedNext = false;
		try {
			cpSync(sourceDir, siblingNext, { recursive: true, dereference: false });
			normalizeAppBundlePermissions(siblingNext);
			renameSync(targetDir, siblingPrev);
			movedPrev = true;
			renameSync(siblingNext, targetDir);
			movedNext = true;
			try {
				rmSync(siblingPrev, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup of replaced sibling; new UI is already live.
			}
			return;
		} catch (error) {
			try {
				rmSync(siblingNext, { recursive: true, force: true });
			} catch {
				// Best-effort staging cleanup.
			}
			if (movedPrev && !movedNext && existsSync(siblingPrev)) {
				try {
					rmSync(targetDir, { recursive: true, force: true });
					renameSync(siblingPrev, targetDir);
				} catch {
					// Preserve original lock error below.
				}
			}
			throw wrapLockedRenameError(error, targetDir);
		}
	}
	try {
		replaceDirContentsInPlace(sourceDir, targetDir);
		normalizeAppBundlePermissions(targetDir);
	} catch (error) {
		try {
			replaceDirContentsInPlace(backupDir, targetDir);
			normalizeAppBundlePermissions(targetDir);
		} catch {
			// Best-effort rollback of in-place replacement; rethrow original error.
		}
		throw wrapLockedRenameError(error, targetDir);
	}
}

/**
 * Verifies a signed UI tarball, stages it, backs up the existing `Resources/nsh/`
 * directory, and atomically replaces it. Non-writable/dev environments skip cleanly
 * without blocking backend hot-slot switching.
 */
export function applyUiHotUpdate(params: UiHotSwapParams): UiHotSwapResult {
	if (!SAFE_SLOT_RE.test(params.slotId) || params.slotId.includes("..")) {
		throw new Error("Invalid hot-update slot id for UI swap");
	}
	const tarCheck = verifyTarballBuffer(params.uiTarballBytes, params.uiBundle);
	if (!tarCheck.ok) {
		throw new Error(`UI ${tarCheck.reason}`);
	}
	const stagingRoot = join(params.slotsDir, UI_STAGING_SUBDIR);
	mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
	const stagingDir = join(stagingRoot, `${params.slotId}-${randomBytes(4).toString("hex")}`);
	try {
		const extracted = extractHotTarGzSafe(params.uiTarballBytes, stagingDir);
		if (extracted.files.length === 0) {
			throw new Error("UI hot-update archive is empty");
		}
		verifyStagedUiTree(stagingDir, params.uiBundle.bundleSha256);

		const targetCheck = resolveWritableUiTargetDir(params.env);
		if (!targetCheck.ok) {
			return { applied: false, skippedReason: targetCheck.reason };
		}
		if (!hasNoSymlinksRecursive(targetCheck.targetDir)) {
			return { applied: false, skippedReason: "UI target directory contains symlinks or non-regular files" };
		}

		const backupDir = join(params.slotsDir, UI_BACKUP_SUBDIR, params.slotId);
		createAtomicBackup(targetCheck.targetDir, backupDir);
		try {
			swapDirectoryAtomic(stagingDir, targetCheck.targetDir, backupDir);
		} catch (swapError) {
			if (
				isRegularNonSymlinkDir(backupDir) &&
				!isRegularNonSymlinkFile(join(targetCheck.targetDir, "bundle.nshc"))
			) {
				try {
					mkdirSync(targetCheck.targetDir, { recursive: true });
					replaceDirContentsInPlace(backupDir, targetCheck.targetDir);
					normalizeAppBundlePermissions(targetCheck.targetDir);
				} catch {
					// Preserve original swap error.
				}
			}
			throw swapError;
		}
		return {
			applied: true,
			targetDir: targetCheck.targetDir,
			backupDir,
			bundleSha256: params.uiBundle.bundleSha256,
		};
	} finally {
		rmSync(stagingDir, { recursive: true, force: true });
	}
}

export function restoreUiFromBackup(
	backupDir: string | null | undefined,
	targetDir: string | null | undefined,
	opts?: UiRestoreOptions,
): UiRestoreResult {
	if (!backupDir || !targetDir || !isAbsolute(backupDir) || !isAbsolute(targetDir)) {
		return { ok: false, reason: "Missing UI backup or target directory" };
	}
	if (opts?.allowedBackupRoot && !isStrictSubdirOf(backupDir, opts.allowedBackupRoot)) {
		return { ok: false, reason: "UI backup directory escapes hot-slots/ui-backup" };
	}
	if (!isRegularNonSymlinkDir(backupDir) || !isRegularNonSymlinkFile(join(backupDir, "bundle.nshc"))) {
		return { ok: false, reason: "UI backup directory is invalid or missing bundle.nshc" };
	}
	if (!hasNoSymlinksRecursive(backupDir)) {
		return { ok: false, reason: "UI backup directory contains symlinks or non-regular files" };
	}
	if (!isRegularNonSymlinkDir(targetDir) || !isDirWritable(targetDir)) {
		return { ok: false, reason: "UI target directory is missing or not writable" };
	}
	if (opts?.expectedTargetDir) {
		try {
			if (realpathSync(targetDir) !== realpathSync(opts.expectedTargetDir)) {
				return { ok: false, reason: "UI target directory does not match current DRONE_NSH_UI_DIR" };
			}
		} catch {
			return { ok: false, reason: "Unable to verify UI target directory identity" };
		}
	}
	if (!hasNoSymlinksRecursive(targetDir)) {
		return { ok: false, reason: "UI target directory contains symlinks or non-regular files" };
	}
	try {
		swapDirectoryAtomic(backupDir, targetDir, backupDir);
		return { ok: true };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}
