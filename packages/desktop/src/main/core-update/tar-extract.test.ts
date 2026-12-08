import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { extractTarGzSafe } from "./tar-extract";
import type { CoreUpdateManifest } from "./types";
import { computeSha256Hex, stageVerifiedCoreTarball } from "./verifier";

interface TarTestEntry {
	readonly name: string;
	readonly content?: string | Uint8Array;
	readonly typeflag?: string;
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

function makePaxRecord(key: string, value: string): Buffer {
	const tail = ` ${key}=${value}\n`;
	let len = Buffer.byteLength(tail, "utf8") + String(Buffer.byteLength(tail, "utf8")).length;
	while (Buffer.byteLength(`${len}${tail}`, "utf8") !== len) {
		len = Buffer.byteLength(`${len}${tail}`, "utf8");
	}
	return Buffer.from(`${len}${tail}`, "utf8");
}

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-core-tar-extract-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("extractTarGzSafe PAX and case-collision defenses", () => {
	it("parses multi-record UTF-8 PAX headers accurately and rejects malformed PAX sizes and case collisions", () => {
		const baseDir = makeTempDir();
		const longUtf8Path = `extension-packages/技能文档/长路径测试/${"研究说明".repeat(20)}/index.md`;
		const body = "ok-utf8-pax";
		const paxData = Buffer.concat([
			makePaxRecord("path", longUtf8Path),
			makePaxRecord("size", String(Buffer.byteLength(body, "utf8"))),
		]);
		const paxTar = buildTarGz([
			{ name: "PaxHeader", typeflag: "x", content: paxData },
			{ name: "truncated.md", typeflag: "0", content: body },
		]);
		expect(extractTarGzSafe(paxTar, join(baseDir, "pax-utf8")).files).toEqual([longUtf8Path]);

		const badSizePax = buildTarGz([
			{ name: "PaxHeader", typeflag: "x", content: makePaxRecord("size", "10abc") },
			{ name: "main/core.js", typeflag: "0", content: "0123456789" },
		]);
		expect(() => extractTarGzSafe(badSizePax, join(baseDir, "bad-size"))).toThrow(/Invalid PAX size/);

		const collideTar = buildTarGz([
			{ name: "main/core.js", content: "a" },
			{ name: "Main/core.js", content: "b" },
		]);
		expect(() => extractTarGzSafe(collideTar, join(baseDir, "collide"))).toThrow(/Duplicate tar entry/);
	});
});

describe("stageVerifiedCoreTarball reserved metadata defense", () => {
	const nowMs = Date.parse("2026-12-09T01:00:00.000Z");

	it("rejects tarballs containing reserved core-manifest.json metadata", () => {
		const baseDir = makeTempDir();
		const { publicKey, privateKey } = generateKeyPairSync("ed25519");
		const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
		const baseFiles: Record<string, string> = {
			"main/core.js": "export async function bootDroneCore() {}\n",
			"preload/index.cjs": "module.exports = {};\n",
			"preload/pdf-render.cjs": "module.exports = {};\n",
			"renderer/index.html": "<!doctype html><html><body>ok</body></html>\n",
			"renderer/pdf-render.html": "<!doctype html><html><body>pdf</body></html>\n",
		};
		const tarball = buildTarGz([
			...Object.entries(baseFiles).map(([name, content]) => ({ name, content })),
			{ name: "core-manifest.json", content: "{}" },
		]);
		const hashes: Record<string, string> = {};
		for (const [k, v] of Object.entries(baseFiles)) hashes[k] = computeSha256Hex(Buffer.from(v, "utf8"));
		const manifest: CoreUpdateManifest = {
			schemaVersion: 1,
			version: "0.39.2",
			seq: 10,
			keyId: "k1",
			issuedAt: "2026-12-09T00:00:00.000Z",
			expiresAt: "2027-12-09T00:00:00.000Z",
			shellAbi: "electron-45-abi-150-ssh2-1.17.0",
			minShellVersion: "0.39.1",
			asset: {
				filename: "drone-core-0.39.2.tgz",
				size: tarball.byteLength,
				sha256: computeSha256Hex(tarball),
			},
			files: hashes,
		};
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
				publicKeys: { k1: publicKeyPem },
				nowMs,
			},
		});
		expect(res.ok).toBe(false);
	});
});
