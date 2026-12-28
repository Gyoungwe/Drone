import { createHash } from "node:crypto";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
	installAgentDesktopBinary,
	managedAgentDesktopBinaryPath,
	managedAgentDesktopDir,
	managedAgentDesktopMetaPath,
	sha256Hex,
	verifyManagedAgentDesktopBinary,
} from "./agent-desktop-installer";
import { AGENT_DESKTOP_MANIFEST } from "./agent-desktop-manifest";
import {
	extractAgentDesktopBinaryFromTarGz,
	MAX_AGENT_DESKTOP_UNCOMPRESSED_BYTES,
} from "./agent-desktop-tar";

const tempDirs: string[] = [];
function makeTmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-ad-inst-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

interface TarEntrySpec {
	name: string;
	content?: Buffer;
	typeflag?: string;
}

function buildTarGz(entries: readonly TarEntrySpec[]): Buffer {
	const blocks: Buffer[] = [];
	for (const entry of entries) {
		const content = entry.content ?? Buffer.alloc(0);
		const header = Buffer.alloc(512, 0);
		header.write(entry.name, 0, Math.min(100, entry.name.length), "utf8");
		header.write("0000755\0", 100, 8, "ascii");
		header.write("0000000\0", 108, 8, "ascii");
		header.write("0000000\0", 116, 8, "ascii");
		header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
		header.write("00000000000\0", 136, 12, "ascii");
		header.fill(0x20, 148, 156);
		header[156] = (entry.typeflag ?? "0").charCodeAt(0);
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		let sum = 0;
		for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		blocks.push(header);
		if (content.length > 0) {
			blocks.push(content);
			const rem = content.length % 512;
			if (rem > 0) blocks.push(Buffer.alloc(512 - rem, 0));
		}
	}
	blocks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(blocks));
}

describe("agent-desktop-tar security defenses", () => {
	it("extracts a single valid target binary and rejects symlinks, hardlinks, traversal, absolute paths, bombs, duplicates, and zero matches", () => {
		const valid = buildTarGz([{ name: "agent-desktop", content: Buffer.from("#!/bin/sh\necho ok\n") }]);
		expect(extractAgentDesktopBinaryFromTarGz(valid, "agent-desktop").toString("utf8")).toContain("echo ok");

		const symlink = buildTarGz([{ name: "agent-desktop", typeflag: "2" }]);
		expect(() => extractAgentDesktopBinaryFromTarGz(symlink, "agent-desktop")).toThrow(
			/Disallowed tar entry/i,
		);

		const hardlink = buildTarGz([{ name: "agent-desktop", typeflag: "1" }]);
		expect(() => extractAgentDesktopBinaryFromTarGz(hardlink, "agent-desktop")).toThrow(
			/Disallowed tar entry/i,
		);

		const traversal = buildTarGz([{ name: "../agent-desktop", content: Buffer.from("evil") }]);
		expect(() => extractAgentDesktopBinaryFromTarGz(traversal, "agent-desktop")).toThrow(/Unsafe tar entry/i);

		const absPath = buildTarGz([{ name: "/usr/local/bin/agent-desktop", content: Buffer.from("evil") }]);
		expect(() => extractAgentDesktopBinaryFromTarGz(absPath, "agent-desktop")).toThrow(/Unsafe tar entry/i);

		const zeroMatch = buildTarGz([{ name: "README.md", content: Buffer.from("hi") }]);
		expect(() => extractAgentDesktopBinaryFromTarGz(zeroMatch, "agent-desktop")).toThrow(/not found/i);

		const duplicate = buildTarGz([
			{ name: "a/agent-desktop", content: Buffer.from("one") },
			{ name: "b/agent-desktop", content: Buffer.from("two") },
		]);
		expect(() => extractAgentDesktopBinaryFromTarGz(duplicate, "agent-desktop")).toThrow(/Duplicate/i);

		const bombTar = Buffer.alloc(MAX_AGENT_DESKTOP_UNCOMPRESSED_BYTES + 1024, 0);
		const bombGz = gzipSync(bombTar);
		expect(() => extractAgentDesktopBinaryFromTarGz(bombGz, "agent-desktop")).toThrow();
	});
});

describe("agent-desktop-installer loopback SHA-256 verification", () => {
	it("rejects 1-byte tampered archive with COMPUTER_USE_SHA256_MISMATCH and leaves zero files behind", async () => {
		const agentDir = makeTmp();
		const validArchive = buildTarGz([
			{ name: "agent-desktop", content: Buffer.from("#!/bin/sh\necho v1\n") },
		]);
		const expectedSha = createHash("sha256").update(validArchive).digest("hex");
		const tampered = Buffer.from(validArchive);
		const lastIdx = tampered.length - 1;
		tampered[lastIdx] = (tampered[lastIdx] ?? 0) ^ 0x01;

		const server = createServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "application/gzip" });
			res.end(tampered);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		const baseUrl = `http://127.0.0.1:${port}`;
		try {
			await expect(
				installAgentDesktopBinary({
					agentDir,
					platform: "darwin",
					arch: "arm64",
					allowLoopbackBaseUrl: baseUrl,
					downloadUrlOverride: `${baseUrl}/agent-desktop.tar.gz`,
					expectedSha256Override: expectedSha,
				}),
			).rejects.toMatchObject({ code: "COMPUTER_USE_SHA256_MISMATCH" });
			expect(existsSync(managedAgentDesktopDir(agentDir))).toBe(false);
		} finally {
			server.close();
		}
	});
});

describe("agent-desktop-installer happy path", () => {
	it("downloads, verifies SHA-256, extracts binary with 0755 and meta with 0600, and verifies integrity", async () => {
		const agentDir = makeTmp();
		const payload = Buffer.from("#!/bin/sh\necho 1.4.1\n");
		const archive = buildTarGz([{ name: "pkg/agent-desktop", content: payload }]);
		const expectedSha = createHash("sha256").update(archive).digest("hex");

		const server = createServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "application/gzip", "Content-Length": String(archive.length) });
			res.end(archive);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		const baseUrl = `http://127.0.0.1:${port}`;
		try {
			const res = await installAgentDesktopBinary({
				agentDir,
				platform: "darwin",
				arch: "arm64",
				allowLoopbackBaseUrl: baseUrl,
				downloadUrlOverride: `${baseUrl}/agent-desktop.tar.gz`,
				expectedSha256Override: expectedSha,
			});
			expect(res.binaryPath).toBe(managedAgentDesktopBinaryPath(agentDir, "darwin"));
			expect(res.metaPath).toBe(managedAgentDesktopMetaPath(agentDir));
			expect(readFileSync(res.binaryPath).equals(payload)).toBe(true);
			if (process.platform !== "win32") {
				expect(statSync(res.binaryPath).mode & 0o777).toBe(0o755);
				expect(statSync(res.metaPath).mode & 0o777).toBe(0o600);
			}
			// Rewrite archiveSha256 to pinned manifest digest to verify full metadata & nlink checks.
			writeFileSync(
				res.metaPath,
				JSON.stringify({ ...res.meta, archiveSha256: AGENT_DESKTOP_MANIFEST["darwin/arm64"].sha256 }),
				{ mode: 0o600 },
			);
			const verified = verifyManagedAgentDesktopBinary(agentDir, "darwin", "arm64");
			expect(verified).toMatchObject({ status: "ok", command: res.binaryPath, version: "1.4.1" });

			if (process.platform !== "win32") {
				linkSync(res.binaryPath, join(managedAgentDesktopDir(agentDir), "hardlink-copy"));
				expect(verifyManagedAgentDesktopBinary(agentDir, "darwin", "arm64")).toMatchObject({
					status: "corrupted",
				});
			}
		} finally {
			server.close();
		}
	});

	it("rejects mismatched archiveSha256 in managed metadata", () => {
		const agentDir = makeTmp();
		const binDir = managedAgentDesktopDir(agentDir);
		mkdirSync(binDir, { recursive: true, mode: 0o700 });
		const binPath = managedAgentDesktopBinaryPath(agentDir, "darwin");
		writeFileSync(binPath, "#!/bin/sh\necho ok\n", { mode: 0o755 });
		writeFileSync(
			managedAgentDesktopMetaPath(agentDir),
			JSON.stringify({
				schemaVersion: 1,
				version: "1.4.1",
				archiveSha256: "0".repeat(64),
				binarySha256: sha256Hex(Buffer.from("#!/bin/sh\necho ok\n")),
				platform: "darwin",
				arch: "arm64",
				installedAt: new Date().toISOString(),
			}),
			{ mode: 0o600 },
		);
		expect(verifyManagedAgentDesktopBinary(agentDir, "darwin", "arm64")).toMatchObject({
			status: "corrupted",
		});
	});
});

describe("agent-desktop-installer progress throttling", () => {
	it("throttles high-frequency chunk download progress callbacks (>=100ms + pct change) while preserving start/end states", async () => {
		const agentDir = makeTmp();
		const payload = Buffer.alloc(4096, 0x61);
		const archive = buildTarGz([{ name: "agent-desktop", content: payload }]);
		const expectedSha = createHash("sha256").update(archive).digest("hex");
		const chunks: Uint8Array[] = [];
		const chunkCount = 200;
		const step = Math.max(1, Math.ceil(archive.length / chunkCount));
		for (let offset = 0; offset < archive.length; offset += step) {
			chunks.push(archive.subarray(offset, Math.min(archive.length, offset + step)));
		}
		// Pad with 0-byte progress chunks if archive compressed very tightly to ensure 200 pulls
		while (chunks.length < chunkCount) chunks.push(new Uint8Array(0));

		let fakeNow = 1_000;
		const fetchImpl = async () => {
			let idx = 0;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (idx >= chunks.length) {
						controller.close();
						return;
					}
					fakeNow += 5; // 200 chunks * 5ms = 1000ms total (~10 throttled ticks max)
					controller.enqueue(chunks[idx++] as Uint8Array);
				},
			});
			return new Response(body, {
				status: 200,
				headers: { "Content-Length": String(archive.length) },
			});
		};

		const events: Array<{ state: string; progressPct?: number }> = [];
		await installAgentDesktopBinary({
			agentDir,
			platform: "darwin",
			arch: "arm64",
			allowLoopbackBaseUrl: "http://127.0.0.1:9999",
			downloadUrlOverride: "http://127.0.0.1:9999/agent-desktop.tar.gz",
			expectedSha256Override: expectedSha,
			fetchImpl,
			now: () => fakeNow,
			onProgress: (p) => events.push({ state: p.state, progressPct: p.progressPct }),
		});

		expect(events.length).toBeLessThanOrEqual(25);
		expect(events[0]).toEqual({ state: "downloading", progressPct: 0 });
		expect(events.some((e) => e.state === "verifying" && e.progressPct === 100)).toBe(true);
		expect(events.at(-1)).toEqual({ state: "ready", progressPct: 100 });
	});
});
