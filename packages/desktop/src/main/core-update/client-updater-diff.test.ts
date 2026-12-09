import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createCoreUpdateClient,
	LATEST_RELEASE_DOWNLOAD_BASE,
	RELEASE_TAG_DOWNLOAD_BASE,
} from "./client-updater";
import { computeDepsSha256, stageVerifiedDiffTarball } from "./client-updater-diff";
import { activateStagedSlotAsTrial, confirmActiveSlotHealthy, readActiveCoreState } from "./slots";
import {
	CORE_SLOTS_DIR_NAME,
	type CoreUpdateManifest,
	MANIFEST_FILENAME,
	MANIFEST_SIG_FILENAME,
} from "./types";
import { computeSha256Hex, stageVerifiedCoreTarball } from "./verifier";

const FIXED_NOW_MS = () => Date.parse("2026-12-09T01:00:00.000Z");
const SHELL_ABI = "electron-45-abi-143-ssh2-1.17.0";

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-core-diff-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
	buf.write(value.toString(8).padStart(length - 1, "0"), offset, length - 1, "ascii");
	buf[offset + length - 1] = 0;
}

function buildTarGz(files: Readonly<Record<string, string>>): Buffer {
	const chunks: Buffer[] = [];
	for (const [name, content] of Object.entries(files)) {
		const header = Buffer.alloc(512, 0);
		const data = Buffer.from(content, "utf8");
		header.write(name, 0, Math.min(100, name.length), "utf8");
		writeOctal(header, 100, 8, 0o644);
		writeOctal(header, 108, 8, 0);
		writeOctal(header, 116, 8, 0);
		writeOctal(header, 124, 12, data.length);
		writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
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

function hashMap(files: Readonly<Record<string, string>>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [rel, content] of Object.entries(files))
		out[rel] = computeSha256Hex(Buffer.from(content, "utf8"));
	return out;
}

function signManifest(
	manifestObj: Record<string, unknown>,
	privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
) {
	const rawManifest = Buffer.from(JSON.stringify(manifestObj), "utf8");
	const sigBase64 = sign(null, rawManifest, privateKey).toString("base64");
	return { rawManifest, sigBase64 };
}

function makeFixtureFiles(appTag: string, depTag: string): Record<string, string> {
	return {
		"main/core.js": `export const version = "${appTag}";\n`,
		"preload/index.cjs": "module.exports = { preload: true };\n",
		"preload/pdf-render.cjs": "module.exports = { pdf: true };\n",
		"renderer/index.html": `<!doctype html><html><body>${appTag}</body></html>\n`,
		"renderer/pdf-render.html": "<!doctype html><html><body>pdf</body></html>\n",
		"node_modules/shared-dep/index.js": `export const dep = "${depTag}";\n`,
	};
}

function makeStaticFetch(routes: Record<string, () => Response>, requestedUrls: string[]): typeof fetch {
	return (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		requestedUrls.push(url);
		return routes[url]?.() ?? new Response("not found", { status: 404 });
	}) as typeof fetch;
}

function seedConfirmedSlot(
	baseDir: string,
	keyPair: ReturnType<typeof generateKeyPairSync>,
	version: string,
	seq: number,
	files: Record<string, string>,
) {
	const publicKeyPem = keyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
	const tarball = buildTarGz(files);
	const manifest: CoreUpdateManifest = {
		schemaVersion: 1,
		version,
		seq,
		keyId: "v1",
		issuedAt: "2026-12-09T00:00:00.000Z",
		expiresAt: "2027-12-09T00:00:00.000Z",
		shellAbi: SHELL_ABI,
		minShellVersion: "0.39.0",
		asset: {
			filename: `drone-core-${version}.tgz`,
			size: tarball.byteLength,
			sha256: computeSha256Hex(tarball),
		},
		files: hashMap(files),
	};
	const { rawManifest, sigBase64 } = signManifest(
		manifest as unknown as Record<string, unknown>,
		keyPair.privateKey,
	);
	const staged = stageVerifiedCoreTarball({
		baseDir,
		rawManifestBytes: rawManifest,
		sigBase64,
		tarballBytes: tarball,
		verifyOptions: {
			currentShellAbi: SHELL_ABI,
			shellVersion: "0.39.1",
			highWaterSeq: 0,
			publicKeys: { v1: publicKeyPem },
			nowMs: FIXED_NOW_MS(),
		},
	});
	expect(staged.ok).toBe(true);
	if (!staged.ok) throw new Error(staged.reason);
	activateStagedSlotAsTrial(baseDir, { slotId: staged.slotId, version, seq, shellAbi: SHELL_ABI }, "0.39.1");
	confirmActiveSlotHealthy(baseDir, staged.slotId);
	return { manifest, slotId: staged.slotId, slotDir: staged.slotDir, publicKeyPem };
}

function buildSignedNextBundle(
	keyPair: ReturnType<typeof generateKeyPairSync>,
	version: string,
	seq: number,
	files: Record<string, string>,
	extra: Record<string, unknown>,
) {
	const fullTar = buildTarGz(files);
	const manifestObj = {
		schemaVersion: 1,
		version,
		seq,
		keyId: "v1",
		issuedAt: "2026-12-09T00:00:00.000Z",
		expiresAt: "2027-12-09T00:00:00.000Z",
		shellAbi: SHELL_ABI,
		minShellVersion: "0.39.0",
		asset: {
			filename: `drone-core-${version}.tgz`,
			size: fullTar.byteLength,
			sha256: computeSha256Hex(fullTar),
		},
		...extra,
		files: hashMap(files),
	};
	return { fullTar, ...signManifest(manifestObj, keyPair.privateKey) };
}

describe("client-updater static manifest", () => {
	it("fetches static manifest URLs with zero GitHub API calls and returns no-core-assets on 404", async () => {
		const baseDir = makeTempDir();
		const requestedUrls: string[] = [];
		const res = await createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.1",
			shellAbi: SHELL_ABI,
			fetchImpl: makeStaticFetch({}, requestedUrls),
			nowMs: FIXED_NOW_MS,
		}).checkAndStage();
		expect(res.outcome).toBe("no-core-assets");
		expect(requestedUrls).toContain(`${LATEST_RELEASE_DOWNLOAD_BASE}/${MANIFEST_FILENAME}`);
		expect(requestedUrls).toContain(`${LATEST_RELEASE_DOWNLOAD_BASE}/${MANIFEST_SIG_FILENAME}`);
		expect(requestedUrls.some((u) => u.includes("api.github.com"))).toBe(false);
	});
});

describe("client-updater Tier 1 (delta) & Tier 2 (app-layer)", () => {
	it("Tier 1 (delta): downloads only delta tarball, reuses unchanged files from confirmed slot, and stages trial", async () => {
		const baseDir = makeTempDir();
		const keyPair = generateKeyPairSync("ed25519");
		const v1 = seedConfirmedSlot(baseDir, keyPair, "0.39.2", 10, makeFixtureFiles("0.39.2", "dep-1"));
		const v2Files = makeFixtureFiles("0.39.3", "dep-1");
		const deltaTar = buildTarGz({
			"main/core.js": v2Files["main/core.js"] ?? "",
			"renderer/index.html": v2Files["renderer/index.html"] ?? "",
		});
		const deltaName = "drone-core-delta-0.39.2-to-0.39.3.tgz";
		const { rawManifest, sigBase64 } = buildSignedNextBundle(keyPair, "0.39.3", 11, v2Files, {
			delta: {
				fromVersion: "0.39.2",
				fromSeq: 10,
				fromAssetSha256: v1.manifest.asset.sha256,
				filename: deltaName,
				size: deltaTar.byteLength,
				sha256: computeSha256Hex(deltaTar),
			},
		});
		const requestedUrls: string[] = [];
		const deltaUrl = `${RELEASE_TAG_DOWNLOAD_BASE}/v0.39.3/${deltaName}`;
		const fetchImpl = makeStaticFetch(
			{
				[`${LATEST_RELEASE_DOWNLOAD_BASE}/${MANIFEST_FILENAME}`]: () => new Response(rawManifest),
				[`${LATEST_RELEASE_DOWNLOAD_BASE}/${MANIFEST_SIG_FILENAME}`]: () => new Response(sigBase64),
				[deltaUrl]: () =>
					new Response(deltaTar, { headers: { "content-length": String(deltaTar.byteLength) } }),
			},
			requestedUrls,
		);
		const res = await createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.2",
			shellAbi: SHELL_ABI,
			fetchImpl,
			publicKeys: { v1: v1.publicKeyPem },
			nowMs: FIXED_NOW_MS,
		}).checkAndStage();
		expect(res.outcome).toBe("staged");
		expect(requestedUrls).toContain(deltaUrl);
		expect(
			requestedUrls.some((u) => u.endsWith("drone-core-0.39.3.tgz") || u.includes("api.github.com")),
		).toBe(false);
		const active = readActiveCoreState(baseDir, "0.39.1");
		expect(active.current?.version).toBe("0.39.3");
		expect(
			readFileSync(join(baseDir, CORE_SLOTS_DIR_NAME, active.current?.slotId ?? "", "main/core.js"), "utf8"),
		).toContain("0.39.3");
	});
});

describe("client-updater Tier 2 (app-layer)", () => {
	it("Tier 2 (app-layer): reuses node_modules when depsSha256 matches and skips delta mismatch", async () => {
		const baseDir = makeTempDir();
		const keyPair = generateKeyPairSync("ed25519");
		const v1 = seedConfirmedSlot(baseDir, keyPair, "0.39.2", 10, makeFixtureFiles("0.39.2", "dep-same"));
		const v3Files = makeFixtureFiles("0.39.4", "dep-same");
		const appOnly: Record<string, string> = {};
		for (const [k, v] of Object.entries(v3Files)) if (!k.startsWith("node_modules/")) appOnly[k] = v;
		const appTar = buildTarGz(appOnly);
		const depsSha256 = computeDepsSha256(hashMap(v3Files));
		expect(depsSha256).toBeTruthy();
		const appName = "drone-core-app-0.39.4.tgz";
		const { rawManifest, sigBase64 } = buildSignedNextBundle(keyPair, "0.39.4", 12, v3Files, {
			delta: {
				fromVersion: "0.39.3",
				fromSeq: 11,
				fromAssetSha256: "b".repeat(64),
				filename: "drone-core-delta-0.39.3-to-0.39.4.tgz",
				size: 123,
				sha256: "c".repeat(64),
			},
			layers: {
				app: { filename: appName, size: appTar.byteLength, sha256: computeSha256Hex(appTar) },
				depsSha256,
			},
		});
		const requestedUrls: string[] = [];
		const appUrl = `${RELEASE_TAG_DOWNLOAD_BASE}/v0.39.4/${appName}`;
		const fetchImpl = makeStaticFetch(
			{
				[`${LATEST_RELEASE_DOWNLOAD_BASE}/${MANIFEST_FILENAME}`]: () => new Response(rawManifest),
				[`${LATEST_RELEASE_DOWNLOAD_BASE}/${MANIFEST_SIG_FILENAME}`]: () => new Response(sigBase64),
				[appUrl]: () => new Response(appTar),
			},
			requestedUrls,
		);
		const res = await createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.2",
			shellAbi: SHELL_ABI,
			fetchImpl,
			publicKeys: { v1: v1.publicKeyPem },
			nowMs: FIXED_NOW_MS,
		}).checkAndStage();
		expect(res.outcome).toBe("staged");
		expect(requestedUrls).toContain(appUrl);
		expect(requestedUrls.some((u) => u.endsWith("drone-core-0.39.4.tgz"))).toBe(false);
	});
});

function setupSymlinkFallbackFixture() {
	const baseDir = makeTempDir();
	const keyPair = generateKeyPairSync("ed25519");
	const v1Files = makeFixtureFiles("0.39.2", "dep-1");
	const v1 = seedConfirmedSlot(baseDir, keyPair, "0.39.2", 10, v1Files);
	const depPath = join(v1.slotDir, "node_modules/shared-dep/index.js");
	unlinkSync(depPath);
	const outsideFile = join(baseDir, "outside.js");
	writeFileSync(outsideFile, v1Files["node_modules/shared-dep/index.js"] ?? "", "utf8");
	symlinkSync(outsideFile, depPath);

	const v2Files = makeFixtureFiles("0.39.3", "dep-1");
	const deltaTar = buildTarGz({
		"main/core.js": v2Files["main/core.js"] ?? "",
		"renderer/index.html": v2Files["renderer/index.html"] ?? "",
	});
	const deltaName = "drone-core-delta-0.39.2-to-0.39.3.tgz";
	const bundle = buildSignedNextBundle(keyPair, "0.39.3", 11, v2Files, {
		delta: {
			fromVersion: "0.39.2",
			fromSeq: 10,
			fromAssetSha256: v1.manifest.asset.sha256,
			filename: deltaName,
			size: deltaTar.byteLength,
			sha256: computeSha256Hex(deltaTar),
		},
	});
	return { baseDir, v1, deltaTar, deltaName, ...bundle };
}

describe("client-updater Tier 3 fallback & symlink security", () => {
	it("warns and seamlessly falls back to full tarball when prev slot has symlink/corruption", async () => {
		const { baseDir, v1, deltaTar, deltaName, fullTar, rawManifest, sigBase64 } =
			setupSymlinkFallbackFixture();
		const directFail = stageVerifiedDiffTarball({
			baseDir,
			rawManifestBytes: rawManifest,
			sigBase64,
			tarballBytes: deltaTar,
			expectedAsset: { size: deltaTar.byteLength, sha256: computeSha256Hex(deltaTar) },
			prevSlotDir: v1.slotDir,
			reuseFilter: () => true,
			verifyOptions: {
				currentShellAbi: SHELL_ABI,
				shellVersion: "0.39.1",
				highWaterSeq: 10,
				publicKeys: { v1: v1.publicKeyPem },
				nowMs: FIXED_NOW_MS(),
			},
		});
		expect(directFail.ok).toBe(false);

		const onLog = vi.fn();
		const fetchImpl = makeStaticFetch(
			{
				[`${LATEST_RELEASE_DOWNLOAD_BASE}/${MANIFEST_FILENAME}`]: () => new Response(rawManifest),
				[`${LATEST_RELEASE_DOWNLOAD_BASE}/${MANIFEST_SIG_FILENAME}`]: () => new Response(sigBase64),
				[`${RELEASE_TAG_DOWNLOAD_BASE}/v0.39.3/${deltaName}`]: () => new Response(deltaTar),
				[`${RELEASE_TAG_DOWNLOAD_BASE}/v0.39.3/drone-core-0.39.3.tgz`]: () => new Response(fullTar),
			},
			[],
		);
		const res = await createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.2",
			shellAbi: SHELL_ABI,
			fetchImpl,
			publicKeys: { v1: v1.publicKeyPem },
			nowMs: FIXED_NOW_MS,
			onLog,
		}).checkAndStage();
		expect(res.outcome).toBe("staged");
		expect(onLog).toHaveBeenCalledWith(
			"warn",
			expect.stringContaining("falling back to full tarball"),
			expect.anything(),
		);
	});
});
