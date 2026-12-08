import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { activateStagedSlotAsTrial, confirmActiveSlotHealthy, selectBootSlot } from "./slots";
import { stageVerifiedCoreTarball, verifySignedManifest } from "./verifier";

const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");
const BUILD_SCRIPT_URL = pathToFileURL(join(REPO_ROOT, "scripts/build-core-update.mjs")).href;
const LONG_SUBDIR =
	"extension-nested-segment-alpha/extension-nested-segment-beta/extension-nested-segment-gamma/extension-nested-segment-delta/extension-nested-segment-epsilon";

interface BuildResult {
	readonly tarballPath: string;
	readonly manifestPath: string;
	readonly sigPath: string;
}

function createRoundTripFixture(tmp: string) {
	const desktopOutDir = join(tmp, "out");
	const extensionPackagesDir = join(tmp, "ext/node_modules");
	const harnessDir = join(tmp, "harness");
	const piPackageSourceDir = join(tmp, "pi-sdk");
	for (const d of [
		join(desktopOutDir, "main"),
		join(desktopOutDir, "preload"),
		join(desktopOutDir, "renderer/assets"),
		join(extensionPackagesDir, "@gyoungwe/demo", LONG_SUBDIR),
		join(harnessDir, "src"),
		join(piPackageSourceDir, "docs"),
	]) {
		mkdirSync(d, { recursive: true });
	}
	writeFileSync(join(desktopOutDir, "main/core.js"), "export async function bootDroneCore() {}\n");
	writeFileSync(join(desktopOutDir, "preload/index.cjs"), "module.exports = { ok: true };\n");
	writeFileSync(join(desktopOutDir, "preload/pdf-render.cjs"), "module.exports = { pdf: true };\n");
	writeFileSync(join(desktopOutDir, "renderer/index.html"), "<!doctype html><html></html>\n");
	writeFileSync(join(desktopOutDir, "renderer/pdf-render.html"), "<!doctype html><html></html>\n");
	writeFileSync(join(desktopOutDir, "renderer/assets/index.js"), "console.log('bundle');\n");
	writeFileSync(
		join(extensionPackagesDir, "@gyoungwe/demo", LONG_SUBDIR, "very-long-pax-entry-filename.js"),
		"export const longPath = true;\n",
	);
	writeFileSync(join(harnessDir, "package.json"), '{"name":"@gyoungwe/drone-harness"}\n');
	writeFileSync(join(harnessDir, "src/index.ts"), "export const h = 1;\n");
	writeFileSync(join(piPackageSourceDir, "package.json"), '{"name":"@earendil-works/pi-coding-agent"}\n');
	writeFileSync(join(piPackageSourceDir, "docs/intro.md"), "# intro\n");
	return { desktopOutDir, extensionPackagesDir, harnessDir, piPackageSourceDir };
}

function assertBootSelection(
	baseDir: string,
	slotId: string,
	shellAbi: string,
	pubPem: string,
	nowMs: number,
): void {
	const selection = selectBootSlot(baseDir, {
		shellVersion: "0.39.1",
		shellAbi,
		publicKeys: { v1: pubPem },
		nowMs,
	});
	expect(selection.source).toBe("hot-slot");
	if (selection.source !== "hot-slot") return;

	expect(existsSync(selection.mainEntry)).toBe(true);
	expect(existsSync(join(selection.preloadDir, "index.cjs"))).toBe(true);
	expect(existsSync(join(selection.rendererDir, "index.html"))).toBe(true);
	expect(selection.extensionPackageRoots.length).toBe(2);
	expect(selection.piPackageDir).toBe(join(selection.slotDir, "pi-package"));
	expect(
		existsSync(
			join(
				selection.slotDir,
				"extension-packages/node_modules/@gyoungwe/demo",
				LONG_SUBDIR,
				"very-long-pax-entry-filename.js",
			),
		),
	).toBe(true);
	expect(confirmActiveSlotHealthy(baseDir, slotId).current?.status).toBe("confirmed");
}

async function runBuildAndVerifyRoundTrip(tmp: string): Promise<void> {
	const mod = (await import(BUILD_SCRIPT_URL)) as {
		buildCoreUpdate: (opts: Record<string, unknown>) => BuildResult;
	};
	const fixture = createRoundTripFixture(tmp);
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const shellAbi = "electron-45-abi-150-ssh2-1.17.0";
	const nowMs = Date.parse("2026-12-09T02:00:00.000Z");
	const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

	const built = mod.buildCoreUpdate({
		...fixture,
		outDir: join(tmp, "dist"),
		version: "0.39.2",
		minShellVersion: "0.39.1",
		shellAbi,
		keyId: "v1",
		privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		nowMs,
	});
	const rawManifest = readFileSync(built.manifestPath);
	const sigBase64 = readFileSync(built.sigPath, "utf8");
	const verifyOptions = {
		currentShellAbi: shellAbi,
		shellVersion: "0.39.1",
		highWaterSeq: 0,
		publicKeys: { v1: pubPem },
		nowMs: nowMs + 60_000,
	};

	expect(verifySignedManifest(rawManifest, sigBase64, verifyOptions).ok).toBe(true);
	const baseDir = join(tmp, "userData/core-updates");
	const staged = stageVerifiedCoreTarball({
		baseDir,
		rawManifestBytes: rawManifest,
		sigBase64,
		tarballBytes: readFileSync(built.tarballPath),
		verifyOptions,
	});
	expect(staged.ok).toBe(true);
	if (!staged.ok) return;

	activateStagedSlotAsTrial(
		baseDir,
		{
			slotId: staged.slotId,
			version: staged.manifest.version,
			seq: staged.manifest.seq,
			shellAbi: staged.manifest.shellAbi,
		},
		"0.39.1",
	);
	assertBootSelection(baseDir, staged.slotId, shellAbi, pubPem, nowMs + 120_000);
}

describe("core-update build -> verify -> stage -> selectBootSlot round-trip", () => {
	it("verifies, extracts, stages, and boots a bundle produced by build-core-update.mjs", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "drone-t896b-e2e-"));
		try {
			await runBuildAndVerifyRoundTrip(tmp);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("ensures built desktop out/main/index.js and out/main/core.js have zero shared ./chunks/ coupling", () => {
		const mainOutDir = join(REPO_ROOT, "packages/desktop/out/main");
		const corePath = join(mainOutDir, "core.js");
		const indexPath = join(mainOutDir, "index.js");
		if (!existsSync(corePath) || !existsSync(indexPath)) return;
		expect(existsSync(join(mainOutDir, "chunks"))).toBe(false);
		expect(readFileSync(corePath, "utf8")).not.toMatch(/from\s*["']\.\/chunks\//);
		expect(readFileSync(indexPath, "utf8")).not.toMatch(/from\s*["']\.\/chunks\//);
	});
});
