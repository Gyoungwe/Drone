import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
	activateStagedSlotAsTrial,
	confirmActiveSlotHealthy,
	readActiveCoreState,
	rollbackTrialSlot,
	selectBootSlot,
} from "./slots";
import { ACTIVE_STATE_FILENAME, CORE_SLOTS_DIR_NAME, type CoreUpdateManifest } from "./types";
import { computeSha256Hex, stageVerifiedCoreTarball } from "./verifier";

const SHELL_ABI = "electron-45-abi-143-ssh2-1.17.0";
const NOW_MS = Date.parse("2026-12-09T01:00:00.000Z");

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
	buf.write(value.toString(8).padStart(length - 1, "0"), offset, length - 1, "ascii");
	buf[offset + length - 1] = 0;
}

function buildTarGz(files: Record<string, string>): Buffer {
	const chunks: Buffer[] = [];
	for (const [name, content] of Object.entries(files)) {
		const header = Buffer.alloc(512, 0);
		const data = Buffer.from(content, "utf8");
		header.write(name, 0, Math.min(100, name.length), "utf8");
		writeOctal(header, 100, 8, 0o644);
		writeOctal(header, 108, 8, 0);
		writeOctal(header, 116, 8, 0);
		writeOctal(header, 124, 12, data.length);
		writeOctal(header, 136, 12, Math.floor(NOW_MS / 1000));
		header.fill(0x20, 148, 156);
		header[156] = "0".charCodeAt(0);
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		let checksum = 0;
		for (let i = 0; i < 512; i += 1) checksum += header[i] ?? 0;
		writeOctal(header, 148, 7, checksum);
		header[155] = 0x20;
		chunks.push(header, data);
		const pad = (512 - (data.length % 512)) % 512;
		if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
	}
	chunks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(chunks));
}

function stageSignedSlot(
	baseDir: string,
	keyPair: ReturnType<typeof generateKeyPairSync>,
	version: string,
	seq: number,
	highWaterSeq: number,
) {
	const publicKeyPem = keyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
	const files = {
		"main/core.js": `export async function bootDroneCore() { return "${version}"; }\n`,
		"preload/index.cjs": "module.exports = {};\n",
		"preload/pdf-render.cjs": "module.exports = {};\n",
		"renderer/index.html": `<!doctype html><html><body>${version}</body></html>\n`,
		"renderer/pdf-render.html": "<!doctype html><html><body>pdf</body></html>\n",
	};
	const tarball = buildTarGz(files);
	const hashes: Record<string, string> = {};
	for (const [k, v] of Object.entries(files)) hashes[k] = computeSha256Hex(Buffer.from(v, "utf8"));
	const manifest: CoreUpdateManifest = {
		schemaVersion: 1,
		version,
		seq,
		keyId: "k1",
		issuedAt: "2026-12-09T00:00:00.000Z",
		expiresAt: "2027-12-09T00:00:00.000Z",
		shellAbi: SHELL_ABI,
		minShellVersion: "0.39.0",
		asset: {
			filename: `drone-core-${version}.tgz`,
			size: tarball.byteLength,
			sha256: computeSha256Hex(tarball),
		},
		files: hashes,
	};
	const raw = Buffer.from(JSON.stringify(manifest), "utf8");
	const sig = sign(null, raw, keyPair.privateKey).toString("base64");
	const staged = stageVerifiedCoreTarball({
		baseDir,
		rawManifestBytes: raw,
		sigBase64: sig,
		tarballBytes: tarball,
		verifyOptions: {
			currentShellAbi: SHELL_ABI,
			shellVersion: "0.39.1",
			highWaterSeq,
			publicKeys: { k1: publicKeyPem },
			nowMs: NOW_MS,
		},
	});
	if (!staged.ok) throw new Error(`stage failed: ${staged.reason}`);
	activateStagedSlotAsTrial(baseDir, { slotId: staged.slotId, version, seq, shellAbi: SHELL_ABI }, "0.39.1");
	return { slotId: staged.slotId, slotDir: staged.slotDir, publicKeys: { k1: publicKeyPem } };
}

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-core-update-slots-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("A/B core-update slot state machine", () => {
	it("falls back to builtin when active.json is missing or corrupted", () => {
		const baseDir = makeTempDir();
		expect(
			selectBootSlot(baseDir, { shellVersion: "0.39.1", shellAbi: SHELL_ABI, nowMs: NOW_MS }).source,
		).toBe("builtin");

		writeFileSync(join(baseDir, ACTIVE_STATE_FILENAME), "{corrupt-json");
		expect(
			selectBootSlot(baseDir, { shellVersion: "0.39.1", shellAbi: SHELL_ABI, nowMs: NOW_MS }).source,
		).toBe("builtin");
	});

	it("increments trialAttempts before booting, promotes on confirmHealthy, and GCs stale slots", () => {
		const baseDir = makeTempDir();
		const keys = generateKeyPairSync("ed25519");
		const s1 = stageSignedSlot(baseDir, keys, "0.39.2", 1, 0);

		const boot1 = selectBootSlot(baseDir, {
			shellVersion: "0.39.1",
			shellAbi: SHELL_ABI,
			publicKeys: s1.publicKeys,
			nowMs: NOW_MS,
		});
		expect(boot1.source).toBe("hot-slot");
		expect(readActiveCoreState(baseDir).current?.trialAttempts).toBe(1);

		confirmActiveSlotHealthy(baseDir, s1.slotId);
		expect(readActiveCoreState(baseDir).current?.status).toBe("confirmed");

		// Stage a stale orphan directory + a new slot s2 and confirm s2 -> orphan is GC'd, s1 kept as lastKnownGood
		const orphanDir = join(baseDir, CORE_SLOTS_DIR_NAME, "0.39.0-deadbeef");
		mkdirSync(orphanDir, { recursive: true });
		const s2 = stageSignedSlot(baseDir, keys, "0.39.3", 2, 1);
		confirmActiveSlotHealthy(baseDir, s2.slotId);

		expect(existsSync(orphanDir)).toBe(false);
		expect(existsSync(s1.slotDir)).toBe(true);
		expect(existsSync(s2.slotDir)).toBe(true);
		expect(readActiveCoreState(baseDir).lastKnownGood?.slotId).toBe(s1.slotId);
	});
});

describe("core-update trial rollback and quarantine", () => {
	it("auto-quarantines a trial slot after 2 failed attempts and falls back to lastKnownGood", () => {
		const baseDir = makeTempDir();
		const keys = generateKeyPairSync("ed25519");
		const good = stageSignedSlot(baseDir, keys, "0.39.2", 1, 0);
		confirmActiveSlotHealthy(baseDir, good.slotId);

		const bad = stageSignedSlot(baseDir, keys, "0.39.3", 2, 1);
		// Attempt 1 (simulates crash before confirmHealthy)
		const attempt1 = selectBootSlot(baseDir, {
			shellVersion: "0.39.1",
			shellAbi: SHELL_ABI,
			publicKeys: bad.publicKeys,
			nowMs: NOW_MS,
		});
		expect(attempt1.source).toBe("hot-slot");
		if (attempt1.source === "hot-slot") expect(attempt1.slot.slotId).toBe(bad.slotId);

		// Attempt 2 (simulates crash again)
		const attempt2 = selectBootSlot(baseDir, {
			shellVersion: "0.39.1",
			shellAbi: SHELL_ABI,
			publicKeys: bad.publicKeys,
			nowMs: NOW_MS,
		});
		expect(attempt2.source).toBe("hot-slot");
		expect(readActiveCoreState(baseDir).current?.trialAttempts).toBe(2);

		// Attempt 3 -> auto-quarantine bad slot and fall back to lastKnownGood (0.39.2)
		const attempt3 = selectBootSlot(baseDir, {
			shellVersion: "0.39.1",
			shellAbi: SHELL_ABI,
			publicKeys: bad.publicKeys,
			nowMs: NOW_MS,
		});
		expect(attempt3.source).toBe("hot-slot");
		if (attempt3.source === "hot-slot") expect(attempt3.slot.slotId).toBe(good.slotId);
		expect(readActiveCoreState(baseDir).quarantined).toContain(bad.slotId);
	});

	it("rolls back explicitly via rollbackTrialSlot and restores lastKnownGood", () => {
		const baseDir = makeTempDir();
		const keys = generateKeyPairSync("ed25519");
		const good = stageSignedSlot(baseDir, keys, "0.39.2", 1, 0);
		confirmActiveSlotHealthy(baseDir, good.slotId);
		const bad = stageSignedSlot(baseDir, keys, "0.39.3", 2, 1);

		const after = rollbackTrialSlot(baseDir, bad.slotId, "boot timeout");
		expect(after.current?.slotId).toBe(good.slotId);
		expect(after.quarantined).toContain(bad.slotId);
	});
});

describe("core-update shell upgrade reset and safety hatches", () => {
	it("auto-resets stale hot-update slot when shell DMG/EXE upgrades to >= slot.version", () => {
		const baseDir = makeTempDir();
		const keys = generateKeyPairSync("ed25519");
		const slot = stageSignedSlot(baseDir, keys, "0.39.2", 5, 0);
		confirmActiveSlotHealthy(baseDir, slot.slotId);

		const boot = selectBootSlot(baseDir, {
			shellVersion: "0.39.2",
			shellAbi: SHELL_ABI,
			publicKeys: slot.publicKeys,
			nowMs: NOW_MS,
		});
		expect(boot).toEqual({ source: "builtin", reason: "shell-upgraded" });
		expect(existsSync(slot.slotDir)).toBe(false);
		const state = readActiveCoreState(baseDir);
		expect(state.current).toBeNull();
		expect(state.highWaterSeq).toBe(5);
		expect(state.shellVersionAtInstall).toBe("0.39.2");
	});

	it("honors --safe-mode and DRONE_DISABLE_HOT_UPDATES=1 escape hatches", () => {
		const baseDir = makeTempDir();
		const keys = generateKeyPairSync("ed25519");
		const slot = stageSignedSlot(baseDir, keys, "0.39.2", 1, 0);
		confirmActiveSlotHealthy(baseDir, slot.slotId);

		expect(
			selectBootSlot(baseDir, {
				shellVersion: "0.39.1",
				shellAbi: SHELL_ABI,
				safeMode: true,
				publicKeys: slot.publicKeys,
				nowMs: NOW_MS,
			}),
		).toEqual({ source: "builtin", reason: "safe-mode" });

		expect(
			selectBootSlot(baseDir, {
				shellVersion: "0.39.1",
				shellAbi: SHELL_ABI,
				env: { DRONE_DISABLE_HOT_UPDATES: "1" },
				publicKeys: slot.publicKeys,
				nowMs: NOW_MS,
			}),
		).toEqual({ source: "builtin", reason: "safe-mode" });
	});

	it("falls back to builtin when active slot files are tampered or undeclared files are injected on disk", () => {
		const baseDir = makeTempDir();
		const keys = generateKeyPairSync("ed25519");
		const slot = stageSignedSlot(baseDir, keys, "0.39.2", 1, 0);
		confirmActiveSlotHealthy(baseDir, slot.slotId);
		mkdirSync(join(slot.slotDir, "node_modules", "ssh2"), { recursive: true });
		writeFileSync(join(slot.slotDir, "node_modules", "ssh2", "index.js"), "// injected\n");

		expect(
			selectBootSlot(baseDir, {
				shellVersion: "0.39.1",
				shellAbi: SHELL_ABI,
				publicKeys: slot.publicKeys,
				nowMs: NOW_MS,
			}).source,
		).toBe("builtin");

		const slot2 = stageSignedSlot(baseDir, keys, "0.39.3", 2, 1);
		confirmActiveSlotHealthy(baseDir, slot2.slotId);
		writeFileSync(join(slot2.slotDir, "main", "core.js"), "// tampered!\n");

		const boot = selectBootSlot(baseDir, {
			shellVersion: "0.39.1",
			shellAbi: SHELL_ABI,
			publicKeys: slot2.publicKeys,
			nowMs: NOW_MS,
		});
		expect(boot.source).toBe("builtin");
	});
});
