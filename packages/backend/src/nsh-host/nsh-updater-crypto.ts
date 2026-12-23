import { createHash, timingSafeEqual, verify } from "node:crypto";
import { compareSemver } from "./nsh-updater";

/**
 * Production offline Ed25519 SPKI PEM public keys keyed by `keyId`.
 * Used to verify signed NSH hot-update manifests (`PUBLIC_KEYS.v1`).
 */
export const PUBLIC_KEYS: Readonly<Record<string, string>> = Object.freeze({
	v1: [
		"-----BEGIN PUBLIC KEY-----",
		"MCowBQYDK2VwAyEAyaIpEl9N2NZ8t/enk0q8OM5Fm2BrZEyCdmqe26+VQp4=",
		"-----END PUBLIC KEY-----",
		"",
	].join("\n"),
});

export const NSH_HOT_MANIFEST_SCHEMA_VERSION = 1 as const;
export const NSH_HOT_MANIFEST_FILENAME = "nsh-core-manifest.json";
export const NSH_HOT_MANIFEST_SIG_FILENAME = "nsh-core-manifest.sig";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_NSHPKG_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.nshpkg$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
export const MAX_UI_BUNDLE_BYTES = 32 * 1024 * 1024;
export const MAX_UI_BUILD = 0xffffffff;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

export interface NshHotManifestBundle {
	readonly filename: string;
	readonly sha256: string;
	readonly bytes: number;
}

export interface NshHotManifestUiBundle {
	readonly filename: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly bundleSha256: string;
}

export interface NshHotManifestUiPackage {
	readonly filename: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly build: number;
}

export interface NshHotManifest {
	readonly schemaVersion: typeof NSH_HOT_MANIFEST_SCHEMA_VERSION;
	readonly version: string;
	readonly seq: number;
	readonly keyId: string;
	readonly publishedAt: string;
	readonly minShellVersion: string;
	readonly channel?: "stable" | "rolling";
	readonly commitSha?: string;
	readonly entry?: "nsh-host.mjs";
	readonly entrySha256?: string;
	readonly bundle: NshHotManifestBundle;
	readonly uiBundle?: NshHotManifestUiBundle;
	readonly uiPackage?: NshHotManifestUiPackage;
	readonly notes: string;
}

export interface VerifyNshHotManifestOptions {
	readonly highWaterSeq: number;
	readonly shellVersion: string;
	readonly allowEqualSeq?: boolean;
	readonly publicKeys?: Readonly<Record<string, string>>;
	readonly expectedTarballBytes?: Uint8Array;
}

export type VerifyNshHotManifestResult =
	| { readonly ok: true; readonly manifest: NshHotManifest; readonly slotId: string }
	| {
			readonly ok: false;
			readonly reason: string;
			readonly code:
				| "invalid-manifest"
				| "invalid-signature"
				| "rollback"
				| "shell-incompatible"
				| "sha256-mismatch";
			readonly manifest?: NshHotManifest;
	  };

export function computeSha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function constantTimeHexEqual(actualHex: string, expectedHex: string): boolean {
	const actual = actualHex.toLowerCase();
	const expected = expectedHex.toLowerCase();
	if (!SHA256_HEX_RE.test(actual) || !SHA256_HEX_RE.test(expected)) return false;
	return timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

export function computeHotSlotId(version: string, sha256Hex: string, rollingSeq?: number): string {
	const clean = version.trim().replace(/^v/, "");
	const shortHash = sha256Hex.toLowerCase().slice(0, 8);
	if (typeof rollingSeq === "number" && Number.isSafeInteger(rollingSeq) && rollingSeq > 0) {
		return `${clean}-seq${rollingSeq}-${shortHash}`;
	}
	return `${clean}-${shortHash}`;
}

export function isLoopbackUpdateBaseUrl(rawUrl: string | undefined): boolean {
	if (!rawUrl?.trim()) return false;
	try {
		const parsed = new URL(rawUrl.trim());
		if (parsed.protocol !== "http:") return false;
		if (parsed.username || parsed.password) return false;
		if (!parsed.port) return false;
		return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
	} catch {
		return false;
	}
}

/**
 * Resolves Ed25519 verification keys. Test public key override via
 * `DRONE_UPDATE_PUBLIC_KEY_PEM` is strictly restricted to loopback
 * `DRONE_UPDATE_BASE_URL` (`http://127.0.0.1:<port>` or `http://localhost:<port>`).
 */
export function resolveHotUpdatePublicKeys(
	baseUrl?: string,
	env: NodeJS.ProcessEnv = process.env,
): Readonly<Record<string, string>> {
	if (!isLoopbackUpdateBaseUrl(baseUrl)) return PUBLIC_KEYS;
	const rawOverride = env.DRONE_UPDATE_PUBLIC_KEY_PEM?.trim();
	if (!rawOverride) return PUBLIC_KEYS;
	const pem = rawOverride.includes("BEGIN PUBLIC KEY")
		? rawOverride
		: Buffer.from(rawOverride, "base64").toString("utf8");
	return Object.freeze({ ...PUBLIC_KEYS, v1: pem });
}

function isValidSemver(value: unknown): value is string {
	if (typeof value !== "string" || !value.trim()) return false;
	try {
		compareSemver(value, "0.0.0");
		return true;
	} catch {
		return false;
	}
}

function isSafeBundleFilename(value: unknown): value is string {
	return typeof value === "string" && SAFE_FILENAME_RE.test(value) && value !== "." && value !== "..";
}

function validateBundle(raw: unknown): NshHotManifestBundle | string {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "missing manifest bundle";
	const b = raw as Record<string, unknown>;
	if (!isSafeBundleFilename(b.filename)) return "invalid bundle filename";
	if (typeof b.sha256 !== "string" || !SHA256_HEX_RE.test(b.sha256.toLowerCase())) {
		return "invalid bundle sha256";
	}
	if (typeof b.bytes !== "number" || !Number.isSafeInteger(b.bytes) || b.bytes <= 0) {
		return "invalid bundle bytes";
	}
	return { filename: b.filename, sha256: b.sha256.toLowerCase(), bytes: b.bytes };
}

function validateUiBundle(raw: unknown): NshHotManifestUiBundle | string {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "invalid manifest uiBundle";
	const b = raw as Record<string, unknown>;
	if (!isSafeBundleFilename(b.filename)) return "invalid uiBundle filename";
	if (typeof b.sha256 !== "string" || !SHA256_HEX_RE.test(b.sha256)) return "invalid uiBundle sha256";
	if (typeof b.bundleSha256 !== "string" || !SHA256_HEX_RE.test(b.bundleSha256)) {
		return "invalid uiBundle bundleSha256";
	}
	if (
		typeof b.bytes !== "number" ||
		!Number.isSafeInteger(b.bytes) ||
		b.bytes <= 0 ||
		b.bytes > MAX_UI_BUNDLE_BYTES
	) {
		return "invalid uiBundle bytes";
	}
	return { filename: b.filename, sha256: b.sha256, bytes: b.bytes, bundleSha256: b.bundleSha256 };
}

function validateUiPackage(raw: unknown): NshHotManifestUiPackage | string {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "invalid manifest uiPackage";
	const p = raw as Record<string, unknown>;
	if (
		typeof p.filename !== "string" ||
		!SAFE_NSHPKG_FILENAME_RE.test(p.filename) ||
		p.filename.includes("..")
	) {
		return "invalid uiPackage filename";
	}
	if (typeof p.sha256 !== "string" || !SHA256_HEX_RE.test(p.sha256.toLowerCase())) {
		return "invalid uiPackage sha256";
	}
	if (
		typeof p.bytes !== "number" ||
		!Number.isSafeInteger(p.bytes) ||
		p.bytes <= 0 ||
		p.bytes > MAX_UI_BUNDLE_BYTES
	) {
		return "invalid uiPackage bytes";
	}
	if (
		typeof p.build !== "number" ||
		!Number.isSafeInteger(p.build) ||
		p.build <= 0 ||
		p.build > MAX_UI_BUILD
	) {
		return "invalid uiPackage build";
	}
	return { filename: p.filename, sha256: p.sha256.toLowerCase(), bytes: p.bytes, build: p.build };
}

function validateManifestOptionalFields(m: Record<string, unknown>):
	| {
			readonly channel?: "stable" | "rolling";
			readonly commitSha?: string;
			readonly entry?: "nsh-host.mjs";
			readonly entrySha256?: string;
			readonly uiBundle?: NshHotManifestUiBundle;
			readonly uiPackage?: NshHotManifestUiPackage;
	  }
	| string {
	let channel: "stable" | "rolling" | undefined;
	if (m.channel !== undefined) {
		if (m.channel !== "stable" && m.channel !== "rolling") return "invalid manifest channel";
		channel = m.channel;
	}
	let commitSha: string | undefined;
	if (m.commitSha !== undefined) {
		if (typeof m.commitSha !== "string" || !COMMIT_SHA_RE.test(m.commitSha))
			return "invalid manifest commitSha";
		commitSha = m.commitSha.toLowerCase();
	}
	let entryMeta: { readonly entry: "nsh-host.mjs"; readonly entrySha256: string } | undefined;
	if (m.entry !== undefined || m.entrySha256 !== undefined) {
		if (
			m.entry !== "nsh-host.mjs" ||
			typeof m.entrySha256 !== "string" ||
			!SHA256_HEX_RE.test(m.entrySha256.toLowerCase())
		) {
			return "invalid manifest entry or entrySha256";
		}
		entryMeta = { entry: "nsh-host.mjs", entrySha256: m.entrySha256.toLowerCase() };
	}
	let uiBundle: NshHotManifestUiBundle | undefined;
	if (m.uiBundle !== undefined) {
		const checked = validateUiBundle(m.uiBundle);
		if (typeof checked === "string") return checked;
		uiBundle = checked;
	}
	let uiPackage: NshHotManifestUiPackage | undefined;
	if (m.uiPackage !== undefined) {
		const checked = validateUiPackage(m.uiPackage);
		if (typeof checked === "string") return checked;
		uiPackage = checked;
	}
	return {
		...(channel ? { channel } : {}),
		...(commitSha ? { commitSha } : {}),
		...(entryMeta ?? {}),
		...(uiBundle ? { uiBundle } : {}),
		...(uiPackage ? { uiPackage } : {}),
	};
}

function validateManifestShape(raw: unknown): NshHotManifest | string {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "manifest must be a JSON object";
	const m = raw as Record<string, unknown>;
	if (m.schemaVersion !== NSH_HOT_MANIFEST_SCHEMA_VERSION) return "unsupported manifest schemaVersion";
	if (!isValidSemver(m.version)) return "invalid manifest version";
	if (typeof m.seq !== "number" || !Number.isSafeInteger(m.seq) || m.seq <= 0) {
		return "invalid manifest seq";
	}
	if (typeof m.keyId !== "string" || !m.keyId.trim()) return "missing manifest keyId";
	if (typeof m.publishedAt !== "string" || Number.isNaN(Date.parse(m.publishedAt))) {
		return "invalid publishedAt";
	}
	if (!isValidSemver(m.minShellVersion)) return "invalid minShellVersion";
	const bundle = validateBundle(m.bundle);
	if (typeof bundle === "string") return bundle;
	const optional = validateManifestOptionalFields(m);
	if (typeof optional === "string") return optional;
	const notes = typeof m.notes === "string" ? m.notes : "";
	return {
		schemaVersion: NSH_HOT_MANIFEST_SCHEMA_VERSION,
		version: m.version.trim().replace(/^v/, ""),
		seq: m.seq,
		keyId: m.keyId.trim(),
		publishedAt: m.publishedAt,
		minShellVersion: m.minShellVersion.trim().replace(/^v/, ""),
		...optional,
		bundle,
		notes,
	};
}

function verifyEd25519(rawBytes: Uint8Array, sigBase64: string, publicKeyPem: string): boolean {
	try {
		const sigBuf = Buffer.from(sigBase64.trim(), "base64");
		if (sigBuf.length !== 64) return false;
		return verify(null, rawBytes, publicKeyPem, sigBuf);
	} catch {
		return false;
	}
}

export function verifyTarballBuffer(
	tarballBytes: Uint8Array,
	bundle: NshHotManifestBundle,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
	if (tarballBytes.byteLength !== bundle.bytes) {
		return {
			ok: false,
			reason: `tarball size mismatch: expected ${bundle.bytes}, got ${tarballBytes.byteLength}`,
		};
	}
	const actual = computeSha256Hex(tarballBytes);
	if (!constantTimeHexEqual(actual, bundle.sha256)) {
		return { ok: false, reason: "tarball sha256 mismatch" };
	}
	return { ok: true };
}

/**
 * Verifies an Ed25519-signed `nsh-core-manifest.json` against schema, signature,
 * anti-rollback `seq`, `minShellVersion`, and optional tarball SHA-256.
 */
export function verifyNshHotManifest(
	rawManifestBytes: Uint8Array,
	sigBase64: string,
	opts: VerifyNshHotManifestOptions,
): VerifyNshHotManifestResult {
	if (rawManifestBytes.byteLength === 0) {
		return { ok: false, code: "invalid-manifest", reason: "empty manifest" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(Buffer.from(rawManifestBytes).toString("utf8"));
	} catch {
		return { ok: false, code: "invalid-manifest", reason: "malformed manifest JSON" };
	}
	const shaped = validateManifestShape(parsed);
	if (typeof shaped === "string") {
		return { ok: false, code: "invalid-manifest", reason: shaped };
	}

	const keys = opts.publicKeys ?? PUBLIC_KEYS;
	const publicKeyPem = keys[shaped.keyId];
	if (!publicKeyPem) {
		return { ok: false, code: "invalid-signature", reason: `unknown keyId: ${shaped.keyId}` };
	}
	if (!verifyEd25519(rawManifestBytes, sigBase64, publicKeyPem)) {
		return { ok: false, code: "invalid-signature", reason: "invalid Ed25519 signature" };
	}
	const seqOk = opts.allowEqualSeq ? shaped.seq >= opts.highWaterSeq : shaped.seq > opts.highWaterSeq;
	if (!seqOk) {
		return {
			ok: false,
			code: "rollback",
			reason: `manifest seq ${shaped.seq} rejected by highWaterSeq ${opts.highWaterSeq}`,
			manifest: shaped,
		};
	}
	if (compareSemver(opts.shellVersion, shaped.minShellVersion) < 0) {
		return {
			ok: false,
			code: "shell-incompatible",
			reason: `shellVersion ${opts.shellVersion} below minShellVersion ${shaped.minShellVersion}`,
			manifest: shaped,
		};
	}
	if (opts.expectedTarballBytes) {
		const tarCheck = verifyTarballBuffer(opts.expectedTarballBytes, shaped.bundle);
		if (!tarCheck.ok) {
			return { ok: false, code: "sha256-mismatch", reason: tarCheck.reason, manifest: shaped };
		}
	}
	const slotId = computeHotSlotId(
		shaped.version,
		shaped.bundle.sha256,
		shaped.channel === "rolling" ? shaped.seq : undefined,
	);
	return { ok: true, manifest: shaped, slotId };
}
