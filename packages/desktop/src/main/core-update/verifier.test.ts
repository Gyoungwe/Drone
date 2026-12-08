import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { type CoreUpdateManifest, REQUIRED_MANIFEST_FILES } from "./types";
import {
	computeSha256Hex,
	PUBLIC_KEYS,
	stageVerifiedCoreTarball,
	verifySignedManifest,
	verifySlotFiles,
} from "./verifier";

interface TarTestEntry {
	readonly name: string;
	readonly content?: string | Uint8Array;
	readonly typeflag?: string;
	readonly linkname?: string;
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
	const str = value.toString(8).padStart(length - 1, "0");
	buf.write(str, offset, length - 1, "ascii");
	buf[offset + length - 1] = 0;
}

function buildTarGz(entries: readonly TarTestEntry[]): Buffer {
	const chunks: Buffer[] = [];
	for (const entry of entries) {
		const header = Buffer.alloc(512, 0);
		const data =
			entry.content === undefined
				? Buffer.alloc(0)
				: typeof entry.content === "string"
					? Buffer.from(entry.content, "utf8")
					: Buffer.from(entry.content);
		header.write(entry.name, 0, Math.min(100, entry.name.length), "utf8");
		writeOctal(header, 100, 8, 0o644);
		writeOctal(header, 108, 8, 0);
		writeOctal(header, 116, 8, 0);
		writeOctal(header, 124, 12, data.length);
		writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
		header.fill(0x20, 148, 156);
		header[156] = (entry.typeflag ?? "0").charCodeAt(0);
		if (entry.linkname) {
			header.write(entry.linkname, 157, Math.min(100, entry.linkname.length), "utf8");
		}
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		let checksum = 0;
		for (let i = 0; i < 512; i += 1) checksum += header[i] ?? 0;
		writeOctal(header, 148, 7, checksum);
		header[155] = 0x20;
		chunks.push(header);
		if (data.length > 0) {
			chunks.push(data);
			const pad = (512 - (data.length % 512)) % 512;
			if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
		}
	}
	chunks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(chunks));
}

function makeKeyPair() {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	return {
		publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
		privateKey,
	};
}

function makeValidBundle(
	overrides: Partial<CoreUpdateManifest> = {},
	extraEntries: readonly TarTestEntry[] = [],
) {
	const baseFiles: Record<string, string> = {
		"main/core.js": "export async function bootDroneCore() {}\n",
		"preload/index.cjs": "module.exports = {};\n",
		"preload/pdf-render.cjs": "module.exports = {};\n",
		"renderer/index.html": "<!doctype html><html><body>ok</body></html>\n",
		"renderer/pdf-render.html": "<!doctype html><html><body>pdf</body></html>\n",
	};
	const tarEntries: TarTestEntry[] = [
		...Object.entries(baseFiles).map(([name, content]) => ({ name, content })),
		...extraEntries,
	];
	const tarball = buildTarGz(tarEntries);
	const filesHashes: Record<string, string> = {};
	for (const [rel, content] of Object.entries(baseFiles)) {
		filesHashes[rel] = computeSha256Hex(Buffer.from(content, "utf8"));
	}
	const manifest: CoreUpdateManifest = {
		schemaVersion: 1,
		version: "0.39.2",
		seq: 10,
		keyId: "test-key-1",
		issuedAt: "2026-12-09T00:00:00.000Z",
		expiresAt: "2027-12-09T00:00:00.000Z",
		shellAbi: "electron-45-abi-143-ssh2-1.17.0",
		minShellVersion: "0.39.0",
		asset: {
			filename: "drone-core-0.39.2.tgz",
			size: tarball.byteLength,
			sha256: computeSha256Hex(tarball),
		},
		files: filesHashes,
		...overrides,
	};
	return { manifest, tarball };
}

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-core-update-verifier-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("PUBLIC_KEYS production key", () => {
	const nowMs = Date.parse("2026-12-09T01:00:00.000Z");

	it("ships a valid Ed25519 SPKI public key for v1 and rejects manifests signed by another key", () => {
		const pem = PUBLIC_KEYS.v1;
		expect(typeof pem).toBe("string");
		const keyObj = createPublicKey(pem ?? "");
		expect(keyObj.type).toBe("public");
		expect(keyObj.asymmetricKeyType).toBe("ed25519");

		const { privateKey: foreignKey } = makeKeyPair();
		const { manifest } = makeValidBundle({ keyId: "v1" });
		const raw = Buffer.from(JSON.stringify(manifest), "utf8");
		const foreignSig = sign(null, raw, foreignKey).toString("base64");

		const res = verifySignedManifest(raw, foreignSig, {
			currentShellAbi: manifest.shellAbi,
			shellVersion: "0.39.1",
			highWaterSeq: 0,
			nowMs,
		});
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.reason).toBe("invalid Ed25519 signature");
			expect(res.code).toBeUndefined();
		}
	});
});

describe("verifySignedManifest", () => {
	const nowMs = Date.parse("2026-12-09T01:00:00.000Z");

	it("accepts a valid Ed25519-signed manifest", () => {
		const { publicKeyPem, privateKey } = makeKeyPair();
		const { manifest } = makeValidBundle();
		const raw = Buffer.from(JSON.stringify(manifest), "utf8");
		const sig = sign(null, raw, privateKey).toString("base64");

		const res = verifySignedManifest(raw, sig, {
			currentShellAbi: manifest.shellAbi,
			shellVersion: "0.39.1",
			highWaterSeq: 9,
			publicKeys: { "test-key-1": publicKeyPem },
			nowMs,
		});
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.manifest.version).toBe("0.39.2");
			expect(res.slotId).toBe(`0.39.2-${manifest.asset.sha256.slice(0, 8)}`);
		}
	});

	it("rejects tampered bytes, unknown keyId, expired manifest, and rollback/revoked seq", () => {
		const { publicKeyPem, privateKey } = makeKeyPair();
		const { manifest } = makeValidBundle();
		const raw = Buffer.from(JSON.stringify(manifest), "utf8");
		const sig = sign(null, raw, privateKey).toString("base64");
		const baseOpts = {
			currentShellAbi: manifest.shellAbi,
			shellVersion: "0.39.1",
			highWaterSeq: 9,
			publicKeys: { "test-key-1": publicKeyPem },
			nowMs,
		};

		const tampered = Buffer.from(raw);
		tampered[tampered.length - 2] = tampered[tampered.length - 2] === 0x20 ? 0x0a : 0x20;
		expect(verifySignedManifest(tampered, sig, baseOpts).ok).toBe(false);
		expect(verifySignedManifest(raw, sig, { ...baseOpts, publicKeys: {} }).ok).toBe(false);
		expect(
			verifySignedManifest(raw, sig, { ...baseOpts, nowMs: Date.parse("2028-01-01T00:00:00.000Z") }).ok,
		).toBe(false);
		expect(verifySignedManifest(raw, sig, { ...baseOpts, highWaterSeq: 10 }).ok).toBe(false);

		const revoked = makeValidBundle({ seq: 10, minAllowedSeq: 12 }).manifest;
		const revokedRaw = Buffer.from(JSON.stringify(revoked), "utf8");
		const revokedSig = sign(null, revokedRaw, privateKey).toString("base64");
		expect(verifySignedManifest(revokedRaw, revokedSig, baseOpts).ok).toBe(false);
	});

	it("rejects ABI mismatch, old shell version, quarantined version, and incomplete files map", () => {
		const { publicKeyPem, privateKey } = makeKeyPair();
		const { manifest } = makeValidBundle();
		const raw = Buffer.from(JSON.stringify(manifest), "utf8");
		const sig = sign(null, raw, privateKey).toString("base64");
		const baseOpts = {
			currentShellAbi: manifest.shellAbi,
			shellVersion: "0.39.1",
			highWaterSeq: 9,
			publicKeys: { "test-key-1": publicKeyPem },
			nowMs,
		};

		expect(
			verifySignedManifest(raw, sig, { ...baseOpts, currentShellAbi: "electron-46-abi-145-ssh2-1.17.0" }).ok,
		).toBe(false);
		expect(verifySignedManifest(raw, sig, { ...baseOpts, shellVersion: "0.38.9" }).ok).toBe(false);
		expect(verifySignedManifest(raw, sig, { ...baseOpts, quarantined: ["0.39.2"] }).ok).toBe(false);

		const incompleteFiles = { ...manifest.files };
		delete incompleteFiles[REQUIRED_MANIFEST_FILES[0]];
		const badRaw = Buffer.from(JSON.stringify({ ...manifest, files: incompleteFiles }), "utf8");
		const badSig = sign(null, badRaw, privateKey).toString("base64");
		expect(verifySignedManifest(badRaw, badSig, baseOpts).ok).toBe(false);
	});
});

describe("stageVerifiedCoreTarball", () => {
	const nowMs = Date.parse("2026-12-09T01:00:00.000Z");

	it("stages a valid signed tarball atomically into a 0o700 immutable slot", () => {
		const baseDir = makeTempDir();
		const { publicKeyPem, privateKey } = makeKeyPair();
		const { manifest, tarball } = makeValidBundle();
		const raw = Buffer.from(JSON.stringify(manifest), "utf8");
		const sig = sign(null, raw, privateKey).toString("base64");

		const res = stageVerifiedCoreTarball({
			baseDir,
			rawManifestBytes: raw,
			sigBase64: sig,
			tarballBytes: tarball,
			verifyOptions: {
				currentShellAbi: manifest.shellAbi,
				shellVersion: "0.39.1",
				highWaterSeq: 0,
				publicKeys: { "test-key-1": publicKeyPem },
				nowMs,
			},
		});
		expect(res.ok).toBe(true);
		if (res.ok) {
			if (process.platform !== "win32") {
				expect(statSync(res.slotDir).mode & 0o777).toBe(0o700);
			}
			expect(verifySlotFiles(res.slotDir, manifest.files).ok).toBe(true);
		}
	});

	it.each([
		["path traversal", [{ name: "../escape.js", content: "bad" }]],
		["symlink entry", [{ name: "main/link.js", typeflag: "2", linkname: "/etc/passwd" }]],
		["hardlink entry", [{ name: "main/hard.js", typeflag: "1", linkname: "main/core.js" }]],
		["native .node binary", [{ name: "main/evil.node", content: "elf" }]],
		["macOS .dylib binary", [{ name: "main/evil.dylib", content: "macho" }]],
		["Windows .exe binary", [{ name: "main/evil.exe", content: "pe" }]],
		["nested .framework bundle", [{ name: "Evil.framework/Versions/A/Evil", content: "x" }]],
	])("rejects malicious tarball containing %s", (_label, extra) => {
		const baseDir = makeTempDir();
		const { publicKeyPem, privateKey } = makeKeyPair();
		const { manifest, tarball } = makeValidBundle({}, extra);
		const raw = Buffer.from(JSON.stringify(manifest), "utf8");
		const sig = sign(null, raw, privateKey).toString("base64");

		const res = stageVerifiedCoreTarball({
			baseDir,
			rawManifestBytes: raw,
			sigBase64: sig,
			tarballBytes: tarball,
			verifyOptions: {
				currentShellAbi: manifest.shellAbi,
				shellVersion: "0.39.1",
				highWaterSeq: 0,
				publicKeys: { "test-key-1": publicKeyPem },
				nowMs,
			},
		});
		expect(res.ok).toBe(false);
	});
});

describe("verifySlotFiles integrity", () => {
	const nowMs = Date.parse("2026-12-09T01:00:00.000Z");

	it("rejects tarball SHA-256 mismatch and post-extraction symlink tampering", () => {
		const baseDir = makeTempDir();
		const { publicKeyPem, privateKey } = makeKeyPair();
		const { manifest, tarball } = makeValidBundle();
		const raw = Buffer.from(JSON.stringify(manifest), "utf8");
		const sig = sign(null, raw, privateKey).toString("base64");

		// Flip a byte in tarball while keeping same length
		const badTar = Buffer.from(tarball);
		badTar[badTar.length - 1] = (badTar[badTar.length - 1] ?? 0) ^ 0xff;
		const badRes = stageVerifiedCoreTarball({
			baseDir,
			rawManifestBytes: raw,
			sigBase64: sig,
			tarballBytes: badTar,
			verifyOptions: {
				currentShellAbi: manifest.shellAbi,
				shellVersion: "0.39.1",
				highWaterSeq: 0,
				publicKeys: { "test-key-1": publicKeyPem },
				nowMs,
			},
		});
		expect(badRes.ok).toBe(false);

		// Stage cleanly, then inject a symlink and verifySlotFiles rejects it
		const okRes = stageVerifiedCoreTarball({
			baseDir,
			rawManifestBytes: raw,
			sigBase64: sig,
			tarballBytes: tarball,
			verifyOptions: {
				currentShellAbi: manifest.shellAbi,
				shellVersion: "0.39.1",
				highWaterSeq: 0,
				publicKeys: { "test-key-1": publicKeyPem },
				nowMs,
			},
		});
		expect(okRes.ok).toBe(true);
		if (okRes.ok) {
			// Inject undeclared JS file under slot node_modules -> must fail closed
			mkdirSync(join(okRes.slotDir, "node_modules", "ssh2"), { recursive: true });
			writeFileSync(join(okRes.slotDir, "node_modules", "ssh2", "index.js"), "module.exports = {};\n");
			const extraRes = verifySlotFiles(okRes.slotDir, manifest.files);
			expect(extraRes.ok).toBe(false);
			if (!extraRes.ok) expect(extraRes.reason).toContain("undeclared file");
			rmSync(join(okRes.slotDir, "node_modules"), { recursive: true, force: true });
			expect(verifySlotFiles(okRes.slotDir, manifest.files).ok).toBe(true);

			writeFileSync(join(baseDir, "outside.txt"), "secret");
			symlinkSync(join(baseDir, "outside.txt"), join(okRes.slotDir, "sneaky-link"));
			expect(verifySlotFiles(okRes.slotDir, manifest.files).ok).toBe(false);
		}
	});
});
