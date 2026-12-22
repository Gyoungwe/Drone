#!/usr/bin/env node
/**
 * Builds and Ed25519-signs a Drone NSH hot-update bundle:
 *   - drone-nsh-core-<version>.tgz
 *   - nsh-core-manifest.json
 *   - nsh-core-manifest.sig
 *
 * Reuses `DRONE_CORE_UPDATE_PRIVATE_KEY` (matching `PUBLIC_KEYS.v1`).
 */
import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	sign,
	verify,
} from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { isMainModule } from "./is-main-module.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_MIN_SHELL_VERSION = "0.42.1";
const TAR_BLOCK = 512;
const FORBIDDEN_EXTS = [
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
const SKIP_DIRS = new Set([".git", ".cache", "test", "tests", "__tests__"]);
const SKIP_SUFFIXES = [".map", ".d.ts", ".d.mts", ".d.cts"];
const SHA256_LOWER_RE = /^[0-9a-f]{64}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const MAX_UI_BUNDLE_BYTES = 32 * 1024 * 1024;
const REQUIRED_UI_FILES = ["bundle.nshc", "app.json", "capabilities.json"];

const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

function buildUiBundleArtifact(uiDir, version, seq) {
	const resolvedUiDir = resolve(uiDir);
	if (!existsSync(resolvedUiDir)) throw new Error(`UI source directory not found: ${resolvedUiDir}`);
	const uiEntries = new Map();
	collectFiles(uiEntries, resolvedUiDir);
	for (const required of REQUIRED_UI_FILES) {
		if (!uiEntries.has(required)) {
			throw new Error(`UI source directory missing required file: ${required}`);
		}
	}
	const bundleSha256 = sha256Hex(uiEntries.get("bundle.nshc"));
	const uiTarballBytes = createDeterministicTarGz(uiEntries);
	if (uiTarballBytes.byteLength > MAX_UI_BUNDLE_BYTES) {
		throw new Error(`UI bundle exceeds ${MAX_UI_BUNDLE_BYTES} byte limit: ${uiTarballBytes.byteLength}`);
	}
	const filename = `drone-ui-bundle-${version}-seq${seq}.tar.gz`;
	return {
		filename,
		tarballBytes: uiTarballBytes,
		fileCount: uiEntries.size,
		meta: {
			filename,
			sha256: sha256Hex(uiTarballBytes),
			bytes: uiTarballBytes.byteLength,
			bundleSha256,
		},
	};
}

function resolveHotEntryMetadata(entries) {
	const hostManifestBuf = entries.get("host-manifest.json");
	const hostEntryBuf = entries.get("nsh-host.mjs");
	if (hostManifestBuf) {
		let parsed;
		try {
			parsed = JSON.parse(hostManifestBuf.toString("utf8"));
		} catch {
			throw new Error("Invalid host-manifest.json in hot-update source: malformed JSON");
		}
		if (
			!parsed ||
			typeof parsed !== "object" ||
			Array.isArray(parsed) ||
			parsed.entry !== "nsh-host.mjs" ||
			typeof parsed.entrySha256 !== "string" ||
			!SHA256_LOWER_RE.test(parsed.entrySha256)
		) {
			throw new Error(
				"Invalid host-manifest.json in hot-update source: expected entry='nsh-host.mjs' and 64-char lowercase hex entrySha256",
			);
		}
		if (!hostEntryBuf) {
			throw new Error("host-manifest.json present in hot-update source but nsh-host.mjs is missing");
		}
		const actualSha256 = sha256Hex(hostEntryBuf);
		if (actualSha256 !== parsed.entrySha256) {
			throw new Error(
				`Hot-update nsh-host.mjs SHA-256 mismatch against host-manifest.json: expected ${parsed.entrySha256}, got ${actualSha256}`,
			);
		}
		return { entry: "nsh-host.mjs", entrySha256: actualSha256 };
	}
	if (hostEntryBuf) {
		return { entry: "nsh-host.mjs", entrySha256: sha256Hex(hostEntryBuf) };
	}
	return null;
}
const hasForbiddenExt = (relPath) =>
	relPath.split("/").some((seg) => FORBIDDEN_EXTS.some((ext) => seg.toLowerCase().endsWith(ext)));

const MAX_VERSION_LENGTH = 64;
const hasControlOrWhitespace = (raw) => {
	for (let i = 0; i < raw.length; i += 1) {
		const code = raw.charCodeAt(i);
		if (code <= 0x20 || code === 0x7f) return true;
	}
	return /\s/.test(raw);
};
const SEMVER_PARTS_RE =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SEMVER_RELEASE_RE =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
const NUMERIC_ID_RE = /^(?:0|[1-9]\d*)$/;

function validateRawSemver(raw, label, allowBuildMetadata = false) {
	const invalid = () => new Error(`Invalid ${label}: ${String(raw)}`);
	if (typeof raw !== "string" || !raw || raw.length > MAX_VERSION_LENGTH) throw invalid();
	if (raw !== raw.trim() || hasControlOrWhitespace(raw)) throw invalid();
	const normalized = raw.startsWith("v") ? raw.slice(1) : raw;
	if (!(allowBuildMetadata ? SEMVER_PARTS_RE : SEMVER_RELEASE_RE).test(normalized)) throw invalid();
	return normalized;
}

export function compareSemverBasic(left, right) {
	const parse = (v) => {
		const m = SEMVER_PARTS_RE.exec(validateRawSemver(v, "semver version", true));
		return { nums: [BigInt(m[1]), BigInt(m[2]), BigInt(m[3])], pre: m[4] ? m[4].split(".") : [] };
	};
	const [a, b] = [parse(left), parse(right)];
	for (let i = 0; i < 3; i += 1) if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i] ? 1 : -1;
	if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1;
	for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i += 1) {
		const [x, y] = [a.pre[i], b.pre[i]];
		if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
		if (x === y) continue;
		const [nx, ny] = [NUMERIC_ID_RE.test(x), NUMERIC_ID_RE.test(y)];
		if (nx !== ny) return nx ? -1 : 1;
		return nx ? (BigInt(x) > BigInt(y) ? 1 : -1) : x > y ? 1 : -1;
	}
	return 0;
}

export function deriveNshSeqFromSemver(version) {
	const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? "").trim());
	if (!match) throw new Error(`Invalid semver version: ${version}`);
	const seq = Number(match[1]) * 1_000_000 + Number(match[2]) * 1_000 + Number(match[3]);
	if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error(`Derived seq out of range: ${seq}`);
	return seq;
}

function collectFiles(entries, srcDir, prefix = "") {
	const rootStat = lstatSync(srcDir);
	if (rootStat.isSymbolicLink()) throw new Error(`Symlink forbidden in hot-update source: ${srcDir}`);
	if (rootStat.isFile()) {
		if (hasForbiddenExt(prefix)) throw new Error(`Forbidden extension in hot-update source: ${prefix}`);
		entries.set(prefix, readFileSync(srcDir));
		return;
	}
	for (const name of readdirSync(srcDir).sort()) {
		if (name.startsWith("._") || name === ".DS_Store") continue;
		const abs = join(srcDir, name);
		const rel = prefix ? `${prefix}/${name}` : name;
		const st = lstatSync(abs);
		if (st.isSymbolicLink()) continue;
		if (st.isDirectory()) {
			if (SKIP_DIRS.has(name)) continue;
			collectFiles(entries, abs, rel);
		} else if (st.isFile()) {
			if (hasForbiddenExt(rel) || SKIP_SUFFIXES.some((s) => rel.endsWith(s))) continue;
			entries.set(rel, readFileSync(abs));
		}
	}
}

function createTarHeader(name, size, typeflag, prefix = "") {
	const header = Buffer.alloc(TAR_BLOCK, 0);
	const octalSize = size.toString(8).padStart(11, "0");
	header.write(name, 0, 100, "utf8");
	header.write(`0000644\x000000000\x000000000\x00${octalSize}\x0000000000000\x00`, 100, 48, "ascii");
	header.fill(0x20, 148, 156);
	header.write(typeflag, 156, 1, "ascii");
	header.write("ustar\x0000", 257, 8, "ascii");
	if (prefix) header.write(prefix, 345, 155, "utf8");
	let sum = 0;
	for (let i = 0; i < TAR_BLOCK; i += 1) sum += header[i];
	header.write(`${sum.toString(8).padStart(6, "0")}\x00 `, 148, 8, "ascii");
	return header;
}

function buildPaxPathRecord(relPath) {
	const tail = ` path=${relPath}\n`;
	let len = Buffer.byteLength(tail, "utf8") + String(Buffer.byteLength(tail, "utf8")).length;
	while (Buffer.byteLength(`${len}${tail}`, "utf8") !== len) len = Buffer.byteLength(`${len}${tail}`, "utf8");
	return Buffer.from(`${len}${tail}`, "utf8");
}

function splitUstarPath(relPath) {
	if (Buffer.byteLength(relPath, "utf8") <= 100) return { prefix: "", name: relPath };
	const idx = relPath.indexOf("/", Math.max(0, relPath.length - 101));
	if (idx > 0) {
		const [prefix, name] = [relPath.slice(0, idx), relPath.slice(idx + 1)];
		if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
			return { prefix, name };
		}
	}
	return null;
}

const padTar = (buf) =>
	buf.length % TAR_BLOCK === 0
		? buf
		: Buffer.concat([buf, Buffer.alloc(TAR_BLOCK - (buf.length % TAR_BLOCK), 0)]);

export function createDeterministicTarGz(entries) {
	const chunks = [];
	for (const relPath of [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
		const data = entries.get(relPath);
		const split = splitUstarPath(relPath);
		if (split) {
			chunks.push(createTarHeader(split.name, data.length, "0", split.prefix));
		} else {
			const pax = buildPaxPathRecord(relPath);
			chunks.push(
				createTarHeader("PaxHeader", pax.length, "x"),
				padTar(pax),
				createTarHeader(relPath.slice(-100), data.length, "0"),
			);
		}
		chunks.push(padTar(data));
	}
	chunks.push(Buffer.alloc(TAR_BLOCK * 2, 0));
	return gzipSync(Buffer.concat(chunks), { level: 9 });
}

function resolveSigningKey(opts) {
	if (opts.dryRunEphemeralKey) {
		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		return { privateKey, publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString() };
	}
	const raw = (
		opts.privateKeyPem ??
		process.env.DRONE_HOT_UPDATE_PRIVATE_KEY ??
		process.env.DRONE_CORE_UPDATE_PRIVATE_KEY ??
		""
	).trim();
	if (!raw) {
		throw new Error(
			"Missing DRONE_HOT_UPDATE_PRIVATE_KEY or DRONE_CORE_UPDATE_PRIVATE_KEY environment variable (or pass --dry-run-ephemeral-key).",
		);
	}
	const pem = raw.includes("BEGIN PRIVATE KEY") ? raw : Buffer.from(raw, "base64").toString("utf8");
	const privateKey = createPrivateKey(pem);
	const publicKeyPem = createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString();
	return { privateKey, publicKeyPem };
}

function defaultSourceDir(repoRoot) {
	const staged = join(repoRoot, ".local/nsh-stage/host");
	if (existsSync(staged)) return staged;
	return join(repoRoot, "packages/backend/dist");
}

function signAndWriteHotUpdate(outDir, tarballName, tarballBytes, uiArtifact, manifest, opts) {
	const rawManifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	const { privateKey, publicKeyPem } = resolveSigningKey(opts);
	const signature = sign(null, rawManifestBytes, privateKey);
	const sigBase64 = signature.toString("base64");
	if (!verify(null, rawManifestBytes, publicKeyPem, signature)) {
		throw new Error("Self-verification of Ed25519 signature failed");
	}
	mkdirSync(outDir, { recursive: true });
	const tarballPath = join(outDir, tarballName);
	const manifestPath = join(outDir, "nsh-core-manifest.json");
	const sigPath = join(outDir, "nsh-core-manifest.sig");
	writeFileSync(tarballPath, tarballBytes);
	const uiTarballPath = uiArtifact ? join(outDir, uiArtifact.filename) : null;
	if (uiArtifact && uiTarballPath) writeFileSync(uiTarballPath, uiArtifact.tarballBytes);
	writeFileSync(manifestPath, rawManifestBytes);
	writeFileSync(sigPath, `${sigBase64}\n`, "utf8");
	return { tarballPath, uiTarballPath, manifestPath, sigPath, sigBase64, publicKeyPem };
}

export function buildNshHotUpdate(opts) {
	const version = validateRawSemver(opts.version, "--version");
	const keyId = String(opts.keyId || "v1").trim();
	const outDir = resolve(opts.outDir || join(REPO_ROOT, "dist-nsh/hot-update"));
	const sourceDir = resolve(opts.sourceDir || defaultSourceDir(REPO_ROOT));
	if (!existsSync(sourceDir)) throw new Error(`Hot-update source directory not found: ${sourceDir}`);

	const entries = new Map();
	collectFiles(entries, sourceDir);
	if (entries.size === 0) throw new Error(`Hot-update source directory has no eligible files: ${sourceDir}`);
	const entryMeta = resolveHotEntryMetadata(entries);

	const channel = opts.channel !== undefined ? String(opts.channel).trim() : undefined;
	if (channel !== undefined && channel !== "stable" && channel !== "rolling") {
		throw new Error(`Invalid --channel: ${opts.channel} (expected stable or rolling)`);
	}
	const rawCommitSha = opts.commitSha !== undefined ? String(opts.commitSha).trim() : undefined;
	if (rawCommitSha !== undefined && !COMMIT_SHA_RE.test(rawCommitSha)) {
		throw new Error(`Invalid --commit-sha: ${opts.commitSha}`);
	}
	const commitSha = rawCommitSha ? rawCommitSha.toLowerCase() : undefined;

	const tarballBytes = createDeterministicTarGz(entries);
	const seq = opts.seq !== undefined ? Number(opts.seq) : deriveNshSeqFromSemver(version);
	if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error(`Invalid --seq: ${opts.seq}`);
	const tarballName =
		channel === "rolling" ? `drone-nsh-core-${version}-seq${seq}.tgz` : `drone-nsh-core-${version}.tgz`;
	const uiArtifact = opts.uiDir ? buildUiBundleArtifact(opts.uiDir, version, seq) : null;
	const minShellVersion =
		opts.minShellVersion === undefined
			? DEFAULT_MIN_SHELL_VERSION
			: validateRawSemver(opts.minShellVersion, "--min-shell-version");
	if (compareSemverBasic(version, minShellVersion) < 0) {
		throw new Error(
			`Hot-update version ${version} is below minShellVersion ${minShellVersion}; refusing to emit an unconsumable manifest.`,
		);
	}
	const manifest = {
		schemaVersion: 1,
		version,
		seq,
		keyId,
		publishedAt: opts.publishedAt || new Date().toISOString(),
		minShellVersion,
		...(channel ? { channel } : {}),
		...(commitSha ? { commitSha } : {}),
		...(entryMeta ? { entry: entryMeta.entry, entrySha256: entryMeta.entrySha256 } : {}),
		bundle: { filename: tarballName, sha256: sha256Hex(tarballBytes), bytes: tarballBytes.byteLength },
		...(uiArtifact ? { uiBundle: uiArtifact.meta } : {}),
		notes: String(opts.notes ?? ""),
	};
	const written = signAndWriteHotUpdate(outDir, tarballName, tarballBytes, uiArtifact, manifest, opts);
	return { version, seq, keyId, fileCount: entries.size, manifest, ...written };
}

export function parseArgs(argv) {
	const opts = { keyId: "v1", dryRunEphemeralKey: false };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = argv[i + 1];
		if (arg === "--version" && next) opts.version = argv[++i];
		else if (arg === "--key-id" && next) opts.keyId = argv[++i];
		else if (arg === "--out-dir" && next) opts.outDir = argv[++i];
		else if (arg === "--source-dir" && next) opts.sourceDir = argv[++i];
		else if (arg === "--min-shell-version" && next) opts.minShellVersion = argv[++i];
		else if (arg === "--seq" && next) opts.seq = Number(argv[++i]);
		else if (arg === "--notes" && next) opts.notes = argv[++i];
		else if (arg === "--channel" && next) opts.channel = argv[++i];
		else if (arg === "--commit-sha" && next) opts.commitSha = argv[++i];
		else if (arg === "--ui-dir" && next) opts.uiDir = argv[++i];
		else if (arg === "--dry-run-ephemeral-key") opts.dryRunEphemeralKey = true;
		else throw new Error(`Unknown or incomplete argument: ${arg}`);
	}
	return opts;
}

if (isMainModule(import.meta.url)) {
	const opts = parseArgs(process.argv.slice(2));
	const res = buildNshHotUpdate(opts);
	console.log(
		JSON.stringify({
			ok: true,
			version: res.version,
			seq: res.seq,
			keyId: res.keyId,
			channel: res.manifest.channel ?? "stable",
			fileCount: res.fileCount,
			tarball: res.tarballPath,
			uiTarball: res.uiTarballPath,
			manifest: res.manifestPath,
			sig: res.sigPath,
			sha256: res.manifest.bundle.sha256,
			bytes: res.manifest.bundle.bytes,
		}),
	);
}
