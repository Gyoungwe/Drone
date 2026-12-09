import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCoreUpdateClient, MAX_TARBALL_BYTES } from "./client-updater";
import { readActiveCoreState, writeActiveCoreStateAtomic } from "./slots";
import {
	ACTIVE_STATE_FILENAME,
	CORE_UPDATE_SCHEMA_VERSION,
	type CoreUpdateManifest,
	MANIFEST_FILENAME,
	MANIFEST_SIG_FILENAME,
} from "./types";
import { computeSha256Hex } from "./verifier";

const RELEASE_API = "https://api.github.com/repos/Gyoungwe/Drone/releases/latest";
const MANIFEST_URL = "https://github.com/Gyoungwe/Drone/releases/download/v/core-manifest.json";
const SIG_URL = "https://github.com/Gyoungwe/Drone/releases/download/v/core-manifest.sig";
const TAR_URL = "https://github.com/Gyoungwe/Drone/releases/download/v/core.tgz";
const FIXED_NOW_MS = () => Date.parse("2026-12-09T01:00:00.000Z");

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
	const str = value.toString(8).padStart(length - 1, "0");
	buf.write(str, offset, length - 1, "ascii");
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

function makeSignedBundle(overrides: Partial<CoreUpdateManifest> = {}) {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
	const baseFiles: Record<string, string> = {
		"main/core.js": "export async function bootDroneCore() {}\n",
		"preload/index.cjs": "module.exports = {};\n",
		"preload/pdf-render.cjs": "module.exports = {};\n",
		"renderer/index.html": "<!doctype html><html><body>ok</body></html>\n",
		"renderer/pdf-render.html": "<!doctype html><html><body>pdf</body></html>\n",
	};
	const tarball = buildTarGz(baseFiles);
	const filesHashes: Record<string, string> = {};
	for (const [rel, content] of Object.entries(baseFiles)) {
		filesHashes[rel] = computeSha256Hex(Buffer.from(content, "utf8"));
	}
	const manifest: CoreUpdateManifest = {
		schemaVersion: 1,
		version: "0.39.2",
		seq: 10,
		keyId: "v1",
		issuedAt: "2026-12-09T00:00:00.000Z",
		expiresAt: "2027-12-09T00:00:00.000Z",
		shellAbi: "electron-45-abi-143-ssh2-1.17.0",
		minShellVersion: "0.39.0",
		asset: { filename: "drone-core-0.39.2.tgz", size: tarball.byteLength, sha256: computeSha256Hex(tarball) },
		files: filesHashes,
		...overrides,
	};
	const rawManifest = Buffer.from(JSON.stringify(manifest), "utf8");
	const sigBase64 = sign(null, rawManifest, privateKey).toString("base64");
	return { publicKeyPem, manifest, rawManifest, sigBase64, tarball };
}

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-core-client-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeMockFetch(routes: Record<string, () => Response | Promise<Response>>): typeof fetch {
	return (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		return routes[url]?.() ?? new Response("not found", { status: 404 });
	}) as typeof fetch;
}

function makeReleaseFetch(
	bundle: ReturnType<typeof makeSignedBundle>,
	opts?: { badSig?: boolean; tamperTarball?: boolean; tarHandler?: () => Response },
): typeof fetch {
	const tarBytes = opts?.tamperTarball
		? Buffer.concat([bundle.tarball.subarray(0, -1), Buffer.from([(bundle.tarball.at(-1) ?? 0) ^ 0xff])])
		: bundle.tarball;
	return makeMockFetch({
		[RELEASE_API]: () =>
			new Response(
				JSON.stringify({
					assets: [
						{ name: MANIFEST_FILENAME, browser_download_url: MANIFEST_URL },
						{ name: MANIFEST_SIG_FILENAME, browser_download_url: SIG_URL },
						{ name: bundle.manifest.asset.filename, browser_download_url: TAR_URL },
					],
				}),
				{ status: 200 },
			),
		[MANIFEST_URL]: () => new Response(bundle.rawManifest, { status: 200 }),
		[SIG_URL]: () => new Response(opts?.badSig ? Buffer.alloc(64).toString("base64") : bundle.sigBase64),
		[TAR_URL]:
			opts?.tarHandler ??
			(() =>
				new Response(tarBytes, { status: 200, headers: { "content-length": String(tarBytes.byteLength) } })),
	});
}

describe("createCoreUpdateClient staging", () => {
	it("downloads via safe redirect, verifies Ed25519 signature, unpacks, and activates trial slot", async () => {
		const baseDir = makeTempDir();
		const bundle = makeSignedBundle();
		const redirectedTarUrl = "https://objects.githubusercontent.com/github-production-release-asset/core.tgz";
		const fetchImpl = makeMockFetch({
			[RELEASE_API]: () =>
				new Response(
					JSON.stringify({
						assets: [
							{ name: MANIFEST_FILENAME, browser_download_url: MANIFEST_URL },
							{ name: MANIFEST_SIG_FILENAME, browser_download_url: SIG_URL },
							{ name: bundle.manifest.asset.filename, browser_download_url: TAR_URL },
						],
					}),
				),
			[MANIFEST_URL]: () => new Response(bundle.rawManifest),
			[SIG_URL]: () => new Response(bundle.sigBase64),
			[TAR_URL]: () => new Response(null, { status: 302, headers: { location: redirectedTarUrl } }),
			[redirectedTarUrl]: () =>
				new Response(bundle.tarball, { headers: { "content-length": String(bundle.tarball.byteLength) } }),
		});
		const percents: number[] = [];
		const client = createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.1",
			shellAbi: bundle.manifest.shellAbi,
			fetchImpl,
			releaseApiUrl: RELEASE_API,
			publicKeys: { v1: bundle.publicKeyPem },
			nowMs: FIXED_NOW_MS,
			getAutoRestartEnabled: () => true,
			onProgress: (p) => percents.push(p),
		});
		const res = await client.checkAndStage();
		expect(res.outcome).toBe("staged");
		if (res.outcome === "staged") {
			expect(res.version).toBe("0.39.2");
			expect(res.autoRestartPending).toBe(true);
		}
		expect(percents[0]).toBe(0);
		expect(percents.at(-1)).toBe(100);
		const active = readActiveCoreState(baseDir, "0.39.1");
		expect(active.current?.status).toBe("trial");
		expect(active.current?.version).toBe("0.39.2");
		expect(active.highWaterSeq).toBe(10);
	});
});

describe("createCoreUpdateClient shell fallback", () => {
	it("returns shell-required without downloading tarball when signed manifest needs newer shell", async () => {
		const baseDir = makeTempDir();
		const bundle = makeSignedBundle({ minShellVersion: "0.40.0", version: "0.40.0", seq: 12 });
		const tarFetched = vi.fn();
		const client = createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.1",
			shellAbi: bundle.manifest.shellAbi,
			releaseApiUrl: RELEASE_API,
			fetchImpl: makeReleaseFetch(bundle, {
				tarHandler: () => {
					tarFetched();
					return new Response(bundle.tarball);
				},
			}),
			publicKeys: { v1: bundle.publicKeyPem },
			nowMs: FIXED_NOW_MS,
		});
		const res = await client.checkAndStage();
		expect(res.outcome).toBe("shell-required");
		if (res.outcome === "shell-required") expect(res.version).toBe("0.40.0");
		expect(tarFetched).not.toHaveBeenCalled();
		expect(existsSync(join(baseDir, ACTIVE_STATE_FILENAME))).toBe(false);
	});
});

describe("createCoreUpdateClient security & policy rejections", () => {
	it("rejects bad sig, tampered SHA-256, expired, rollback seq, and quarantined slot without touching active.json", async () => {
		const baseDir = makeTempDir();
		writeActiveCoreStateAtomic(baseDir, {
			schemaVersion: CORE_UPDATE_SCHEMA_VERSION,
			highWaterSeq: 10,
			shellVersionAtInstall: "0.39.1",
			current: null,
			lastKnownGood: null,
			quarantined: ["0.39.5"],
		});
		const before = readActiveCoreState(baseDir, "0.39.1");
		const check = async (
			overrides: Partial<CoreUpdateManifest>,
			opts?: { badSig?: boolean; tamperTarball?: boolean },
		) => {
			const bundle = makeSignedBundle(overrides);
			return createCoreUpdateClient({
				baseDir,
				shellVersion: "0.39.1",
				coreVersion: "0.39.1",
				shellAbi: "electron-45-abi-143-ssh2-1.17.0",
				releaseApiUrl: RELEASE_API,
				fetchImpl: makeReleaseFetch(bundle, opts),
				publicKeys: { v1: bundle.publicKeyPem },
				nowMs: FIXED_NOW_MS,
			}).checkAndStage();
		};
		expect((await check({ seq: 11, shellAbi: "evil-abi", version: "9.9.9" }, { badSig: true })).outcome).toBe(
			"rejected",
		);
		expect((await check({ seq: 11, version: "0.39.3" }, { tamperTarball: true })).outcome).toBe("rejected");
		expect((await check({ seq: 11, version: "0.39.3", expiresAt: "2026-01-01T00:00:00.000Z" })).outcome).toBe(
			"rejected",
		);
		expect((await check({ seq: 10, version: "0.39.3" })).outcome).toBe("rejected");
		expect((await check({ seq: 11, version: "0.39.5" })).outcome).toBe("rejected");
		expect(readActiveCoreState(baseDir, "0.39.1")).toEqual(before);
	});
});

describe("createCoreUpdateClient SSRF & size cap", () => {
	it("refuses SSRF redirect to untrusted host and rejects tarballs exceeding 64 MiB", async () => {
		const baseDir = makeTempDir();
		const bundle = makeSignedBundle({ seq: 11, version: "0.39.3" });
		const ssrfRes = await createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.1",
			shellAbi: bundle.manifest.shellAbi,
			releaseApiUrl: RELEASE_API,
			fetchImpl: makeReleaseFetch(bundle, {
				tarHandler: () =>
					new Response(null, { status: 302, headers: { location: "https://evil.example.com/pwn.tgz" } }),
			}),
			publicKeys: { v1: bundle.publicKeyPem },
			nowMs: FIXED_NOW_MS,
		}).checkAndStage();
		expect(ssrfRes.outcome).toBe("error");
		if (ssrfRes.outcome === "error") expect(ssrfRes.message).toContain("untrusted host");

		const portRes = await createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.1",
			shellAbi: bundle.manifest.shellAbi,
			releaseApiUrl: RELEASE_API,
			fetchImpl: makeReleaseFetch(bundle, {
				tarHandler: () =>
					new Response(null, { status: 302, headers: { location: "https://github.com:8443/pwn.tgz" } }),
			}),
			publicKeys: { v1: bundle.publicKeyPem },
			nowMs: FIXED_NOW_MS,
		}).checkAndStage();
		expect(portRes.outcome).toBe("error");
		if (portRes.outcome === "error") expect(portRes.message).toContain("non-standard HTTPS port");

		const credsRes = await createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.1",
			shellAbi: bundle.manifest.shellAbi,
			releaseApiUrl: RELEASE_API,
			fetchImpl: makeReleaseFetch(bundle, {
				tarHandler: () =>
					new Response(null, { status: 302, headers: { location: "https://user:pass@github.com/pwn.tgz" } }),
			}),
			publicKeys: { v1: bundle.publicKeyPem },
			nowMs: FIXED_NOW_MS,
		}).checkAndStage();
		expect(credsRes.outcome).toBe("error");
		if (credsRes.outcome === "error") expect(credsRes.message).toContain("embedded credentials");

		const bigBundle = makeSignedBundle({
			seq: 11,
			version: "0.39.3",
			asset: { filename: "drone-core-0.39.3.tgz", size: MAX_TARBALL_BYTES + 1, sha256: "a".repeat(64) },
		});
		const bigRes = await createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.1",
			shellAbi: bigBundle.manifest.shellAbi,
			releaseApiUrl: RELEASE_API,
			fetchImpl: makeReleaseFetch(bigBundle),
			publicKeys: { v1: bigBundle.publicKeyPem },
			nowMs: FIXED_NOW_MS,
		}).checkAndStage();
		expect(bigRes.outcome).toBe("rejected");
	});
});

describe("createCoreUpdateClient fallback & autoRestartCoreUpdate=false", () => {
	it("returns no-core-assets when Release lacks core manifest and preserves trial slot when auto-restart is off", async () => {
		const baseDir = makeTempDir();
		const fallbackRes = await createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.1",
			shellAbi: "electron-45-abi-143-ssh2-1.17.0",
			releaseApiUrl: RELEASE_API,
			fetchImpl: makeMockFetch({
				[RELEASE_API]: () =>
					new Response(
						JSON.stringify({
							assets: [{ name: "Drone-0.39.2-arm64.dmg", browser_download_url: "https://github.com/x.dmg" }],
						}),
					),
			}),
			nowMs: FIXED_NOW_MS,
		}).checkAndStage();
		expect(fallbackRes.outcome).toBe("no-core-assets");

		const bundle = makeSignedBundle();
		const res = await createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.1",
			shellAbi: bundle.manifest.shellAbi,
			releaseApiUrl: RELEASE_API,
			fetchImpl: makeReleaseFetch(bundle),
			publicKeys: { v1: bundle.publicKeyPem },
			nowMs: FIXED_NOW_MS,
			getAutoRestartEnabled: () => false,
		}).checkAndStage();
		expect(res.outcome).toBe("staged");
		if (res.outcome === "staged") expect(res.autoRestartPending).toBe(false);
		expect(readActiveCoreState(baseDir, "0.39.1").current?.status).toBe("trial");

		// A fresh client instance seeing the already-staged trial slot on disk reports staged instead of rollback rejection
		const secondRes = await createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.1",
			coreVersion: "0.39.1",
			shellAbi: bundle.manifest.shellAbi,
			releaseApiUrl: RELEASE_API,
			fetchImpl: makeReleaseFetch(bundle),
			publicKeys: { v1: bundle.publicKeyPem },
			nowMs: FIXED_NOW_MS,
			getAutoRestartEnabled: () => false,
		}).checkAndStage();
		expect(secondRes.outcome).toBe("staged");
	});
});
