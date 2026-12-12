import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createCoreUpdateClient,
	LATEST_RELEASE_DOWNLOAD_BASE,
	RELEASE_TAG_DOWNLOAD_BASE,
} from "./client-updater";
import { confirmActiveSlotHealthy, selectBootSlot } from "./slots";
import {
	CORE_SLOTS_DIR_NAME,
	type CoreUpdateManifest,
	MANIFEST_FILENAME,
	MANIFEST_SIG_FILENAME,
} from "./types";
import { stageVerifiedCoreTarball, verifySlotFiles } from "./verifier";

const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");
const BUILD_SCRIPT_URL = pathToFileURL(join(REPO_ROOT, "scripts/build-core-update.mjs")).href;
const SHELL_ABI = "electron-45-abi-150-ssh2-1.17.0";
const BUILD_NOW_MS = Date.parse("2026-12-09T02:00:00.000Z");
const CLIENT_NOW_MS = () => BUILD_NOW_MS + 60_000;

interface BuiltRelease {
	readonly tarballPath: string;
	readonly appTarballPath: string | null;
	readonly deltaTarballPath: string | null;
	readonly manifestPath: string;
	readonly sigPath: string;
	readonly manifest: CoreUpdateManifest;
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createSyntheticWorkspace(tmp: string) {
	const desktopOutDir = join(tmp, "out");
	const extensionPackagesDir = join(tmp, "ext/node_modules");
	const harnessDir = join(tmp, "harness");
	const piPackageSourceDir = join(tmp, "pi-sdk");
	for (const dir of [
		join(desktopOutDir, "main"),
		join(desktopOutDir, "preload"),
		join(desktopOutDir, "renderer/assets"),
		join(extensionPackagesDir, "@gyoungwe/demo/dist"),
		join(harnessDir, "src"),
		join(piPackageSourceDir, "docs"),
		join(tmp, "packages/desktop"),
		join(tmp, "node_modules/pure-leaf"),
	]) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(join(desktopOutDir, "main/core.js"), "export async function bootDroneCore() { return 1; }\n");
	writeFileSync(join(desktopOutDir, "preload/index.cjs"), "module.exports = { ok: true };\n");
	writeFileSync(join(desktopOutDir, "preload/pdf-render.cjs"), "module.exports = { pdf: true };\n");
	writeFileSync(join(desktopOutDir, "renderer/index.html"), "<!doctype html><html>v1</html>\n");
	writeFileSync(join(desktopOutDir, "renderer/pdf-render.html"), "<!doctype html><html>pdf</html>\n");
	writeFileSync(join(desktopOutDir, "renderer/assets/index.js"), "console.log('v1');\n");
	writeFileSync(join(extensionPackagesDir, "@gyoungwe/demo/package.json"), '{"name":"@gyoungwe/demo"}\n');
	writeFileSync(join(extensionPackagesDir, "@gyoungwe/demo/dist/index.mjs"), "export const ext = 1;\n");
	writeFileSync(join(harnessDir, "package.json"), '{"name":"@gyoungwe/drone-harness"}\n');
	writeFileSync(join(harnessDir, "src/index.ts"), "export const h = 1;\n");
	writeFileSync(join(piPackageSourceDir, "package.json"), '{"name":"@earendil-works/pi-coding-agent"}\n');
	writeFileSync(join(piPackageSourceDir, "docs/intro.md"), "# intro\n");
	writeFileSync(join(tmp, "packages/desktop/package.json"), '{"name":"@drone/desktop","version":"0.39.4"}\n');
	writeFileSync(join(tmp, "node_modules/pure-leaf/package.json"), '{"name":"pure-leaf"}\n');
	writeFileSync(join(tmp, "node_modules/pure-leaf/index.js"), "export const ok = true;\n".repeat(300));
	writeFileSync(
		join(tmp, "package-lock.json"),
		JSON.stringify({
			packages: {
				"packages/desktop": { dependencies: { "pure-leaf": "1.0.0" } },
				"node_modules/pure-leaf": {},
			},
		}),
	);
	return { desktopOutDir, extensionPackagesDir, harnessDir, piPackageSourceDir };
}

async function buildVersionedReleases(tmp: string) {
	const mod = (await import(BUILD_SCRIPT_URL)) as {
		buildCoreUpdate: (opts: Record<string, unknown>) => BuiltRelease;
	};
	const fixture = createSyntheticWorkspace(tmp);
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
	const common = {
		...fixture,
		repoRoot: tmp,
		contractsDir: join(REPO_ROOT, "packages/contracts"),
		minShellVersion: "0.39.3",
		shellAbi: SHELL_ABI,
		keyId: "v1",
		privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		nowMs: BUILD_NOW_MS,
	};
	const v1 = mod.buildCoreUpdate({ ...common, outDir: join(tmp, "dist-v1"), version: "0.39.4" });
	writeFileSync(
		join(fixture.desktopOutDir, "main/core.js"),
		"export async function bootDroneCore() { return 2; }\n",
	);
	const v2 = mod.buildCoreUpdate({
		...common,
		outDir: join(tmp, "dist-v2"),
		version: "0.39.5",
		prevManifestPath: v1.manifestPath,
	});
	writeFileSync(
		join(fixture.desktopOutDir, "main/core.js"),
		"export async function bootDroneCore() { return 3; }\n",
	);
	writeFileSync(join(fixture.desktopOutDir, "renderer/index.html"), "<!doctype html><html>v3</html>\n");
	const v3 = mod.buildCoreUpdate({
		...common,
		outDir: join(tmp, "dist-v3"),
		version: "0.39.6",
		prevManifestPath: v2.manifestPath,
	});
	return { v1, v2, v3, pubPem };
}

function seedConfirmedFromBuild(baseDir: string, built: BuiltRelease, pubPem: string) {
	const staged = stageVerifiedCoreTarball({
		baseDir,
		rawManifestBytes: readFileSync(built.manifestPath),
		sigBase64: readFileSync(built.sigPath, "utf8"),
		tarballBytes: readFileSync(built.tarballPath),
		verifyOptions: {
			currentShellAbi: SHELL_ABI,
			shellVersion: "0.39.3",
			highWaterSeq: 0,
			publicKeys: { v1: pubPem },
			nowMs: CLIENT_NOW_MS(),
		},
	});
	expect(staged.ok).toBe(true);
	if (!staged.ok) throw new Error(staged.reason);
	const slotInfo = {
		slotId: staged.slotId,
		version: built.manifest.version,
		seq: built.manifest.seq,
		shellAbi: SHELL_ABI,
	};
	const activePath = join(baseDir, "active.json");
	writeFileSync(
		activePath,
		JSON.stringify({
			schemaVersion: 1,
			highWaterSeq: built.manifest.seq,
			shellVersionAtInstall: "0.39.3",
			current: { ...slotInfo, status: "trial", trialAttempts: 0 },
			lastKnownGood: null,
			quarantined: [],
		}),
	);
	confirmActiveSlotHealthy(baseDir, staged.slotId);
	return staged.slotDir;
}

function makeReleaseFetch(built: BuiltRelease, requested: string[]): typeof fetch {
	const routes: Record<string, Uint8Array> = {
		[`${LATEST_RELEASE_DOWNLOAD_BASE}/${MANIFEST_FILENAME}`]: readFileSync(built.manifestPath),
		[`${LATEST_RELEASE_DOWNLOAD_BASE}/${MANIFEST_SIG_FILENAME}`]: readFileSync(built.sigPath),
		[`${RELEASE_TAG_DOWNLOAD_BASE}/v${built.manifest.version}/${built.manifest.asset.filename}`]:
			readFileSync(built.tarballPath),
	};
	if (built.appTarballPath && built.manifest.layers) {
		routes[`${RELEASE_TAG_DOWNLOAD_BASE}/v${built.manifest.version}/${built.manifest.layers.app.filename}`] =
			readFileSync(built.appTarballPath);
	}
	if (built.deltaTarballPath && built.manifest.delta) {
		routes[`${RELEASE_TAG_DOWNLOAD_BASE}/v${built.manifest.version}/${built.manifest.delta.filename}`] =
			readFileSync(built.deltaTarballPath);
	}
	return (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		requested.push(url);
		const payload = routes[url];
		return payload
			? new Response(Buffer.from(payload), { headers: { "content-length": String(payload.byteLength) } })
			: new Response("not found", { status: 404 });
	}) as typeof fetch;
}

describe("buildCoreUpdate <-> client-updater Tier 1 (delta) round-trip", () => {
	it("upgrades v1 -> v2 via real Tier 1 delta and verifies slot boot", async () => {
		const tmp = makeTempDir("drone-diff-e2e-t1-");
		const { v1, v2, pubPem } = await buildVersionedReleases(tmp);
		expect(v2.deltaTarballPath).toBeTruthy();

		const baseTier1 = join(tmp, "userData-tier1");
		seedConfirmedFromBuild(baseTier1, v1, pubPem);
		const reqTier1: string[] = [];
		const resTier1 = await createCoreUpdateClient({
			baseDir: baseTier1,
			shellVersion: "0.39.3",
			coreVersion: "0.39.4",
			shellAbi: SHELL_ABI,
			fetchImpl: makeReleaseFetch(v2, reqTier1),
			publicKeys: { v1: pubPem },
			nowMs: CLIENT_NOW_MS,
		}).checkAndStage();
		expect(resTier1.outcome).toBe("staged");
		if (resTier1.outcome !== "staged") return;
		expect(reqTier1).toContain(`${RELEASE_TAG_DOWNLOAD_BASE}/v0.39.5/${v2.manifest.delta?.filename}`);
		expect(reqTier1.some((u) => u.endsWith(v2.manifest.asset.filename))).toBe(false);
		expect(verifySlotFiles(join(baseTier1, CORE_SLOTS_DIR_NAME, resTier1.slotId), v2.manifest.files).ok).toBe(
			true,
		);
		expect(
			selectBootSlot(baseTier1, {
				shellVersion: "0.39.3",
				shellAbi: SHELL_ABI,
				publicKeys: { v1: pubPem },
				nowMs: CLIENT_NOW_MS(),
			}).source,
		).toBe("hot-slot");
	});
});

describe("buildCoreUpdate <-> client-updater Tier 2 (app-layer) round-trip", () => {
	it("upgrades v1 -> v3 via real Tier 2 app-layer when delta skips a version but depsSha256 matches", async () => {
		const tmp = makeTempDir("drone-diff-e2e-t2-");
		const { v1, v3, pubPem } = await buildVersionedReleases(tmp);
		expect(v3.appTarballPath).toBeTruthy();

		const baseTier2 = join(tmp, "userData-tier2");
		seedConfirmedFromBuild(baseTier2, v1, pubPem);
		const reqTier2: string[] = [];
		const resTier2 = await createCoreUpdateClient({
			baseDir: baseTier2,
			shellVersion: "0.39.3",
			coreVersion: "0.39.4",
			shellAbi: SHELL_ABI,
			fetchImpl: makeReleaseFetch(v3, reqTier2),
			publicKeys: { v1: pubPem },
			nowMs: CLIENT_NOW_MS,
		}).checkAndStage();
		expect(resTier2.outcome).toBe("staged");
		if (resTier2.outcome !== "staged") return;
		expect(reqTier2).toContain(`${RELEASE_TAG_DOWNLOAD_BASE}/v0.39.6/${v3.manifest.layers?.app.filename}`);
		expect(reqTier2.some((u) => u.endsWith(v3.manifest.asset.filename))).toBe(false);
		expect(verifySlotFiles(join(baseTier2, CORE_SLOTS_DIR_NAME, resTier2.slotId), v3.manifest.files).ok).toBe(
			true,
		);
	});
});

describe("buildCoreUpdate <-> client-updater directory symlink security", () => {
	it("rejects intermediate directory symlink inside prevSlotDir and falls back cleanly to Tier 3 full tarball", async () => {
		const tmp = makeTempDir("drone-diff-dirsym-");
		const { v1, v2, pubPem } = await buildVersionedReleases(tmp);
		const baseDir = join(tmp, "userData-dirsym");
		const prevSlotDir = seedConfirmedFromBuild(baseDir, v1, pubPem);

		// Replace intermediate directory `node_modules/pure-leaf` with symlink pointing outside prevSlotDir
		const externalDir = join(tmp, "escaped-pure-leaf");
		mkdirSync(externalDir, { recursive: true });
		writeFileSync(
			join(externalDir, "package.json"),
			readFileSync(join(prevSlotDir, "node_modules/pure-leaf/package.json")),
		);
		writeFileSync(
			join(externalDir, "index.js"),
			readFileSync(join(prevSlotDir, "node_modules/pure-leaf/index.js")),
		);
		rmSync(join(prevSlotDir, "node_modules/pure-leaf"), { recursive: true, force: true });
		symlinkSync(externalDir, join(prevSlotDir, "node_modules/pure-leaf"));

		const requested: string[] = [];
		const onLog = vi.fn();
		const res = await createCoreUpdateClient({
			baseDir,
			shellVersion: "0.39.3",
			coreVersion: "0.39.4",
			shellAbi: SHELL_ABI,
			fetchImpl: makeReleaseFetch(v2, requested),
			publicKeys: { v1: pubPem },
			nowMs: CLIENT_NOW_MS,
			onLog,
		}).checkAndStage();
		expect(res.outcome).toBe("staged");
		expect(requested).toContain(`${RELEASE_TAG_DOWNLOAD_BASE}/v0.39.5/${v2.manifest.asset.filename}`);
		expect(onLog).toHaveBeenCalledWith(
			"warn",
			expect.stringContaining("falling back to full tarball"),
			expect.anything(),
		);
	});
});
