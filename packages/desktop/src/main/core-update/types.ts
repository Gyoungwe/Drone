import { createRequire } from "node:module";

export const CORE_UPDATE_SCHEMA_VERSION = 1 as const;
export const CORE_UPDATE_DIR_NAME = "core-updates";
export const CORE_SLOTS_DIR_NAME = "slots";
export const ACTIVE_STATE_FILENAME = "active.json";
export const MANIFEST_FILENAME = "core-manifest.json";
export const MANIFEST_SIG_FILENAME = "core-manifest.sig";
export const MAX_TRIAL_ATTEMPTS = 2;
export const BOOT_HEALTH_TIMEOUT_MS = 15_000;

/**
 * Executable and native binary extensions explicitly forbidden inside a hot-update slot.
 * Native ABI or OS-signed binaries must always ship via a full shell installer (DMG/EXE/AppImage).
 */
export const FORBIDDEN_HOT_UPDATE_EXTENSIONS: readonly string[] = [
	".node",
	".dylib",
	".so",
	".dll",
	".exe",
	".framework",
	".app",
	".ps1",
	".bat",
	".cmd",
	".com",
	".msi",
	".pkg",
	".dmg",
];

/** Minimum entry files every verified core-update manifest must enumerate with SHA-256 hashes. */
export const REQUIRED_MANIFEST_FILES = [
	"main/core.js",
	"preload/index.cjs",
	"preload/pdf-render.cjs",
	"renderer/index.html",
	"renderer/pdf-render.html",
] as const;

export interface CoreUpdateAsset {
	readonly filename: string;
	readonly size: number;
	readonly sha256: string;
}

export interface CoreUpdateDeltaAsset extends CoreUpdateAsset {
	readonly fromVersion: string;
	readonly fromSeq: number;
	readonly fromAssetSha256: string;
}

export interface CoreUpdateLayers {
	readonly app: CoreUpdateAsset;
	readonly depsSha256: string;
}

export interface CoreUpdateManifest {
	readonly schemaVersion: 1;
	readonly version: string;
	readonly seq: number;
	readonly minAllowedSeq?: number;
	readonly keyId: string;
	readonly issuedAt: string;
	readonly expiresAt: string;
	readonly shellAbi: string;
	readonly minShellVersion: string;
	readonly asset: CoreUpdateAsset;
	readonly layers?: CoreUpdateLayers;
	readonly delta?: CoreUpdateDeltaAsset;
	readonly files: Readonly<Record<string, string>>;
}

export type SlotStatus = "trial" | "confirmed";

export interface SlotPointer {
	readonly slotId: string;
	readonly version: string;
	readonly seq: number;
	readonly shellAbi: string;
	readonly status: SlotStatus;
	readonly trialAttempts: number;
}

export interface ActiveCoreState {
	readonly schemaVersion: 1;
	readonly highWaterSeq: number;
	readonly shellVersionAtInstall: string;
	readonly current: SlotPointer | null;
	readonly lastKnownGood: SlotPointer | null;
	readonly quarantined: readonly string[];
}

export interface CoreBootContext {
	readonly shellVersion: string;
	readonly coreVersion: string;
	readonly shellAbi: string;
	readonly source: "builtin" | "hot-slot";
	readonly slotId?: string;
	readonly preloadDir: string;
	readonly rendererDir: string;
	readonly extensionPackageRoots: readonly string[];
	readonly piPackageDir?: string;
	readonly confirmHealthy: () => void;
	readonly reportFatalBootError: (reason: string) => void;
}

export interface ParsedSemver {
	readonly major: number;
	readonly minor: number;
	readonly patch: number;
	readonly prerelease: string | null;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(version: string): ParsedSemver | null {
	const match = SEMVER_RE.exec(version.trim());
	if (!match) return null;
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
		prerelease: match[4] ?? null,
	};
}

function comparePrerelease(a: string | null, b: string | null): number {
	if (a === b) return 0;
	if (a === null) return 1;
	if (b === null) return -1;
	const aParts = a.split(".");
	const bParts = b.split(".");
	const len = Math.max(aParts.length, bParts.length);
	for (let i = 0; i < len; i += 1) {
		const left = aParts[i];
		const right = bParts[i];
		if (left === undefined) return -1;
		if (right === undefined) return 1;
		const leftNum = /^\d+$/.test(left) ? Number(left) : null;
		const rightNum = /^\d+$/.test(right) ? Number(right) : null;
		if (leftNum !== null && rightNum !== null) {
			if (leftNum !== rightNum) return leftNum - rightNum;
		} else if (leftNum !== null) {
			return -1;
		} else if (rightNum !== null) {
			return 1;
		} else if (left !== right) {
			return left < right ? -1 : 1;
		}
	}
	return 0;
}

/** Returns true when semver `a >= b`; returns false if either input is not valid semver. */
export function semverGte(a: string, b: string): boolean {
	const left = parseSemver(a);
	const right = parseSemver(b);
	if (!left || !right) return false;
	if (left.major !== right.major) return left.major > right.major;
	if (left.minor !== right.minor) return left.minor > right.minor;
	if (left.patch !== right.patch) return left.patch > right.patch;
	return comparePrerelease(left.prerelease, right.prerelease) >= 0;
}

function readBundledSsh2Version(): string {
	try {
		const req = createRequire(import.meta.url);
		const pkg = req("ssh2/package.json") as { version?: unknown };
		return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "unknown";
	} catch {
		return "unknown";
	}
}

export interface ShellAbiInput {
	readonly electron?: string;
	readonly modules?: string;
	readonly ssh2?: string;
}

/**
 * Computes the deterministic native ABI fingerprint for the immutable desktop shell.
 * A hot-update core bundle is accepted only when its `shellAbi` matches this fingerprint exactly.
 */
export function computeShellAbi(input: ShellAbiInput = {}): string {
	const rawElectron = input.electron ?? process.versions.electron ?? "0";
	const electronMajor = rawElectron.split(".")[0] || "0";
	const modulesAbi = input.modules ?? process.versions.modules ?? "0";
	const ssh2Version = input.ssh2 ?? readBundledSsh2Version();
	return `electron-${electronMajor}-abi-${modulesAbi}-ssh2-${ssh2Version}`;
}
