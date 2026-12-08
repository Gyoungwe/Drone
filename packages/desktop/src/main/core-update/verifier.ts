import { createHash, randomBytes, timingSafeEqual, verify } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { extractTarGzSafe, hasForbiddenExtension, normalizeSafeRelativePath } from "./tar-extract";
import {
	CORE_SLOTS_DIR_NAME,
	CORE_UPDATE_SCHEMA_VERSION,
	type CoreUpdateManifest,
	MANIFEST_FILENAME,
	MANIFEST_SIG_FILENAME,
	parseSemver,
	REQUIRED_MANIFEST_FILES,
	semverGte,
} from "./types";

/**
 * Production offline Ed25519 SPKI PEM public keys keyed by `keyId`.
 * Offline release signing public key (`v1`) baked into the immutable shell and core verifier.
 */
export const PUBLIC_KEYS: Readonly<Record<string, string>> = Object.freeze({
	v1: [
		"-----BEGIN PUBLIC KEY-----",
		"MCowBQYDK2VwAyEAyaIpEl9N2NZ8t/enk0q8OM5Fm2BrZEyCdmqe26+VQp4=",
		"-----END PUBLIC KEY-----",
		"",
	].join("\n"),
});

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
const DEFAULT_CLOCK_SKEW_MS = 5 * 60 * 1000;
const SLOT_METADATA_FILES = new Set<string>([MANIFEST_FILENAME, MANIFEST_SIG_FILENAME]);

export interface VerifyManifestOptions {
	readonly currentShellAbi: string;
	readonly shellVersion: string;
	readonly highWaterSeq: number;
	readonly quarantined?: readonly string[];
	readonly publicKeys?: Readonly<Record<string, string>>;
	readonly nowMs?: number;
	readonly clockSkewMs?: number;
	/** Set true when re-verifying an already-staged slot on boot (`seq >= highWaterSeq`). */
	readonly allowEqualSeq?: boolean;
}

export type VerifyManifestResult =
	| { readonly ok: true; readonly manifest: CoreUpdateManifest; readonly slotId: string }
	| {
			readonly ok: false;
			readonly reason: string;
			readonly code?: "shell-incompatible";
			readonly manifest?: CoreUpdateManifest;
	  };

export function computeSha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function constantTimeHexEqual(actualHex: string, expectedHex: string): boolean {
	if (!SHA256_HEX_RE.test(actualHex) || !SHA256_HEX_RE.test(expectedHex)) return false;
	return timingSafeEqual(Buffer.from(actualHex, "hex"), Buffer.from(expectedHex, "hex"));
}

/** Verifies that `filePath` is a regular non-symlink file whose SHA-256 matches `expectedHex`. */
export function verifyFileSha256(filePath: string, expectedHex: string): boolean {
	if (!SHA256_HEX_RE.test(expectedHex)) return false;
	try {
		const stat = lstatSync(filePath);
		if (stat.isSymbolicLink() || !stat.isFile()) return false;
		const actual = computeSha256Hex(readFileSync(filePath));
		return constantTimeHexEqual(actual, expectedHex);
	} catch {
		return false;
	}
}

function validateManifestShape(raw: unknown): CoreUpdateManifest | string {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "manifest must be a JSON object";
	const m = raw as Record<string, unknown>;
	if (m.schemaVersion !== CORE_UPDATE_SCHEMA_VERSION) return "unsupported manifest schemaVersion";
	if (typeof m.version !== "string" || !parseSemver(m.version)) return "invalid manifest version";
	if (typeof m.seq !== "number" || !Number.isSafeInteger(m.seq) || m.seq <= 0) return "invalid manifest seq";
	const minAllowedSeq = m.minAllowedSeq;
	if (
		minAllowedSeq !== undefined &&
		(typeof minAllowedSeq !== "number" || !Number.isSafeInteger(minAllowedSeq) || minAllowedSeq < 0)
	) {
		return "invalid manifest minAllowedSeq";
	}
	if (typeof m.keyId !== "string" || !m.keyId.trim()) return "missing manifest keyId";
	if (typeof m.issuedAt !== "string" || Number.isNaN(Date.parse(m.issuedAt))) return "invalid issuedAt";
	if (typeof m.expiresAt !== "string" || Number.isNaN(Date.parse(m.expiresAt))) return "invalid expiresAt";
	if (typeof m.shellAbi !== "string" || !m.shellAbi.trim()) return "missing shellAbi";
	if (typeof m.minShellVersion !== "string" || !parseSemver(m.minShellVersion)) {
		return "invalid minShellVersion";
	}
	const payload = validateManifestPayload(m);
	if (typeof payload === "string") return payload;
	return {
		schemaVersion: CORE_UPDATE_SCHEMA_VERSION,
		version: m.version,
		seq: m.seq,
		...(minAllowedSeq !== undefined ? { minAllowedSeq } : {}),
		keyId: m.keyId,
		issuedAt: m.issuedAt,
		expiresAt: m.expiresAt,
		shellAbi: m.shellAbi,
		minShellVersion: m.minShellVersion,
		asset: payload.asset,
		files: payload.files,
	};
}

function validateManifestPayload(
	m: Record<string, unknown>,
): { asset: CoreUpdateManifest["asset"]; files: Record<string, string> } | string {
	const asset = m.asset;
	if (!asset || typeof asset !== "object" || Array.isArray(asset)) return "missing manifest asset";
	const a = asset as Record<string, unknown>;
	if (typeof a.filename !== "string" || !SAFE_FILENAME_RE.test(a.filename)) return "invalid asset filename";
	if (typeof a.size !== "number" || !Number.isSafeInteger(a.size) || a.size <= 0) return "invalid asset size";
	if (typeof a.sha256 !== "string" || !SHA256_HEX_RE.test(a.sha256)) return "invalid asset sha256";
	const files = m.files;
	if (!Array.isArray(files) && files && typeof files === "object") {
		const entries = Object.entries(files as Record<string, unknown>);
		if (entries.length === 0) return "manifest files map is empty";
		const validatedFiles: Record<string, string> = {};
		for (const [relPath, hash] of entries) {
			if (normalizeSafeRelativePath(relPath) !== relPath) return `unsafe manifest file path: ${relPath}`;
			if (typeof hash !== "string" || !SHA256_HEX_RE.test(hash)) return `invalid sha256 for ${relPath}`;
			validatedFiles[relPath] = hash;
		}
		for (const req of REQUIRED_MANIFEST_FILES) {
			if (!(req in validatedFiles)) return `manifest missing required file entry: ${req}`;
		}
		return { asset: { filename: a.filename, size: a.size, sha256: a.sha256 }, files: validatedFiles };
	}
	return "missing manifest files";
}

function verifyEd25519Signature(rawBytes: Uint8Array, sigBase64: string, publicKeyPem: string): boolean {
	try {
		const sigBuf = Buffer.from(sigBase64.trim(), "base64");
		if (sigBuf.length !== 64) return false;
		return verify(null, rawBytes, publicKeyPem, sigBuf);
	} catch {
		return false;
	}
}

export function computeSlotId(version: string, assetSha256: string): string {
	return `${version}-${assetSha256.slice(0, 8)}`;
}

/**
 * Verifies an Ed25519-signed `core-manifest.json` against TUF-lite anti-rollback,
 * anti-freeze, key rotation, shell ABI, and quarantine policies.
 */
export function verifySignedManifest(
	rawManifestBytes: Uint8Array,
	sigBase64: string,
	opts: VerifyManifestOptions,
): VerifyManifestResult {
	if (rawManifestBytes.length === 0) return { ok: false, reason: "empty manifest" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(rawManifestBytes).toString("utf8"));
	} catch {
		return { ok: false, reason: "malformed manifest JSON" };
	}
	const shaped = validateManifestShape(parsed);
	if (typeof shaped === "string") return { ok: false, reason: shaped };

	const keys = opts.publicKeys ?? PUBLIC_KEYS;
	const publicKeyPem = keys[shaped.keyId];
	if (!publicKeyPem) return { ok: false, reason: `unknown keyId: ${shaped.keyId}` };
	if (!verifyEd25519Signature(rawManifestBytes, sigBase64, publicKeyPem)) {
		return { ok: false, reason: "invalid Ed25519 signature" };
	}
	const policyErr = checkManifestPolicy(shaped, opts);
	if (policyErr) return policyErr;
	return { ok: true, manifest: shaped, slotId: computeSlotId(shaped.version, shaped.asset.sha256) };
}

function checkManifestPolicy(
	manifest: CoreUpdateManifest,
	opts: VerifyManifestOptions,
): Extract<VerifyManifestResult, { readonly ok: false }> | null {
	const nowMs = opts.nowMs ?? Date.now();
	const skewMs = opts.clockSkewMs ?? DEFAULT_CLOCK_SKEW_MS;
	const issuedAtMs = Date.parse(manifest.issuedAt);
	const expiresAtMs = Date.parse(manifest.expiresAt);
	if (issuedAtMs > expiresAtMs) return { ok: false, reason: "manifest issuedAt exceeds expiresAt" };
	if (expiresAtMs + skewMs <= nowMs) return { ok: false, reason: "manifest expired" };
	if (manifest.minAllowedSeq !== undefined && manifest.seq < manifest.minAllowedSeq) {
		return { ok: false, reason: "manifest seq below minAllowedSeq" };
	}
	const seqOk = opts.allowEqualSeq ? manifest.seq >= opts.highWaterSeq : manifest.seq > opts.highWaterSeq;
	if (!seqOk) {
		return {
			ok: false,
			reason: `manifest seq ${manifest.seq} rejected by highWaterSeq ${opts.highWaterSeq}`,
		};
	}
	const slotId = computeSlotId(manifest.version, manifest.asset.sha256);
	const quarantined = opts.quarantined ?? [];
	if (quarantined.includes(slotId) || quarantined.includes(manifest.version)) {
		return { ok: false, reason: `version or slot is quarantined: ${slotId}` };
	}
	if (manifest.shellAbi !== opts.currentShellAbi) {
		const reason = `shellAbi mismatch: expected ${opts.currentShellAbi}, got ${manifest.shellAbi}`;
		return { ok: false, reason, code: "shell-incompatible", manifest };
	}
	if (!semverGte(opts.shellVersion, manifest.minShellVersion)) {
		const reason = `shellVersion ${opts.shellVersion} below minShellVersion ${manifest.minShellVersion}`;
		return { ok: false, reason, code: "shell-incompatible", manifest };
	}
	return null;
}

function scanSlotTreeSafety(dir: string, relPrefix: string, foundFiles: Set<string>): string | null {
	for (const entry of readdirSync(dir)) {
		const fullPath = join(dir, entry);
		const relPath = relPrefix ? `${relPrefix}/${entry}` : entry;
		if (hasForbiddenExtension(relPath)) return `forbidden file in slot: ${relPath}`;
		const stat = lstatSync(fullPath);
		if (stat.isSymbolicLink()) return `symlink forbidden in slot: ${relPath}`;
		if (stat.isDirectory()) {
			const nestedErr = scanSlotTreeSafety(fullPath, relPath, foundFiles);
			if (nestedErr) return nestedErr;
		} else if (stat.isFile()) {
			foundFiles.add(relPath);
		} else {
			return `non-regular file forbidden in slot: ${relPath}`;
		}
	}
	return null;
}

/**
 * Verifies every file listed in `expectedFiles` inside `slotDir` and audits the entire slot tree
 * to guarantee zero symlinks, zero path escapes, zero forbidden extensions, and zero undeclared files.
 */
export function verifySlotFiles(
	slotDir: string,
	expectedFiles: Readonly<Record<string, string>>,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
	const root = resolve(slotDir);
	const foundFiles = new Set<string>();
	try {
		const rootStat = lstatSync(root);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
			return { ok: false, reason: "slot root is not a regular directory" };
		}
		const treeErr = scanSlotTreeSafety(root, "", foundFiles);
		if (treeErr) return { ok: false, reason: treeErr };
	} catch (err) {
		return { ok: false, reason: `failed to inspect slot directory: ${String(err)}` };
	}
	for (const relPath of foundFiles) {
		if (!SLOT_METADATA_FILES.has(relPath) && !Object.hasOwn(expectedFiles, relPath)) {
			return { ok: false, reason: `undeclared file in slot: ${relPath}` };
		}
	}
	for (const [relPath, expectedHash] of Object.entries(expectedFiles)) {
		if (normalizeSafeRelativePath(relPath) !== relPath) {
			return { ok: false, reason: `unsafe relative path: ${relPath}` };
		}
		const target = resolve(root, ...relPath.split("/"));
		if (target !== root && !target.startsWith(`${root}${sep}`)) {
			return { ok: false, reason: `path escapes slot root: ${relPath}` };
		}
		if (!verifyFileSha256(target, expectedHash)) {
			return { ok: false, reason: `sha256 mismatch or missing file: ${relPath}` };
		}
	}
	return { ok: true };
}

export interface StageCoreTarballParams {
	readonly baseDir: string;
	readonly rawManifestBytes: Uint8Array;
	readonly sigBase64: string;
	readonly tarballBytes: Uint8Array;
	readonly verifyOptions: VerifyManifestOptions;
}

export type StageCoreTarballResult =
	| {
			readonly ok: true;
			readonly slotId: string;
			readonly slotDir: string;
			readonly manifest: CoreUpdateManifest;
	  }
	| { readonly ok: false; readonly reason: string };

/**
 * Verifies manifest signature & policy, verifies tarball size and SHA-256, safely unpacks into a
 * 0o700 staging directory, verifies all manifest file hashes, and atomically renames into `slots/<slotId>`.
 */
export function stageVerifiedCoreTarball(params: StageCoreTarballParams): StageCoreTarballResult {
	const verified = verifySignedManifest(params.rawManifestBytes, params.sigBase64, {
		...params.verifyOptions,
		allowEqualSeq: false,
	});
	if (!verified.ok) return verified;

	const { manifest, slotId } = verified;
	if (params.tarballBytes.byteLength !== manifest.asset.size) {
		return { ok: false, reason: `tarball size mismatch: expected ${manifest.asset.size}` };
	}
	if (!constantTimeHexEqual(computeSha256Hex(params.tarballBytes), manifest.asset.sha256)) {
		return { ok: false, reason: "tarball sha256 mismatch" };
	}
	const slotsRoot = join(params.baseDir, CORE_SLOTS_DIR_NAME);
	mkdirSync(slotsRoot, { recursive: true, mode: 0o700 });
	const finalSlotDir = join(slotsRoot, slotId);
	const stagingDir = join(slotsRoot, `.staging-${slotId}-${randomBytes(4).toString("hex")}`);
	try {
		const extracted = extractTarGzSafe(params.tarballBytes, stagingDir);
		if (extracted.files.some((f) => SLOT_METADATA_FILES.has(f))) {
			throw new Error("Tarball must not contain reserved core-manifest metadata files");
		}
		writeFileSync(join(stagingDir, MANIFEST_FILENAME), params.rawManifestBytes, { mode: 0o600 });
		writeFileSync(join(stagingDir, MANIFEST_SIG_FILENAME), params.sigBase64.trim(), { mode: 0o600 });
		const filesOk = verifySlotFiles(stagingDir, manifest.files);
		if (!filesOk.ok) {
			rmSync(stagingDir, { recursive: true, force: true });
			return filesOk;
		}
		chmodSync(stagingDir, 0o700);
		if (existsSync(finalSlotDir)) rmSync(finalSlotDir, { recursive: true, force: true });
		renameSync(stagingDir, finalSlotDir);
		return { ok: true, slotId, slotDir: finalSlotDir, manifest };
	} catch (err) {
		rmSync(stagingDir, { recursive: true, force: true });
		return { ok: false, reason: err instanceof Error ? err.message : String(err) };
	}
}
