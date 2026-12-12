import { generateKeyPairSync } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { activateStagedSlotAsTrial, confirmActiveSlotHealthy, selectBootSlot } from "./slots";
import { stageVerifiedCoreTarball, verifySignedManifest } from "./verifier";

const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");
const BUILD_SCRIPT_URL = pathToFileURL(join(REPO_ROOT, "scripts/build-core-update.mjs")).href;
const DEPS_SCRIPT_URL = pathToFileURL(join(REPO_ROOT, "scripts/lib/core-update-deps.mjs")).href;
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
	expect(
		existsSync(
			join(selection.slotDir, "harness-package/node_modules/@gyoungwe/drone-contracts/src/index.ts"),
		),
	).toBe(true);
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
		includeNodeModules: false,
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

function createMinimalPdfBytes(text: string): Uint8Array {
	const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
	const objects = [
		"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
		"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
		"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
		"4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
		`5 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
	];
	let pdf = "%PDF-1.4\n";
	const offsets = [0];
	for (const obj of objects) {
		offsets.push(pdf.length);
		pdf += obj;
	}
	const xrefOffset = pdf.length;
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= objects.length; i += 1) {
		pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
	}
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	return new Uint8Array(Buffer.from(pdf, "ascii"));
}

function copyPrunedTree(
	srcDir: string,
	destRoot: string,
	relPrefix: string,
	isPruned: (rel: string) => boolean,
): void {
	for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
		const rel = `${relPrefix}/${entry.name}`;
		if (isPruned(rel)) continue;
		const src = join(srcDir, entry.name);
		const dst = join(destRoot, rel);
		if (entry.isDirectory()) {
			mkdirSync(dst, { recursive: true });
			copyPrunedTree(src, destRoot, rel, isPruned);
		} else if (entry.isFile()) {
			mkdirSync(join(dst, ".."), { recursive: true });
			copyFileSync(src, dst);
		}
	}
}

function createSyntheticRepoWithDeps(tmp: string): void {
	mkdirSync(join(tmp, "packages/desktop"), { recursive: true });
	mkdirSync(join(tmp, "node_modules/pure-leaf"), { recursive: true });
	writeFileSync(join(tmp, "packages/desktop/package.json"), '{"name":"@drone/desktop","version":"0.39.4"}\n');
	writeFileSync(join(tmp, "node_modules/pure-leaf/package.json"), '{"name":"pure-leaf"}\n');
	writeFileSync(join(tmp, "node_modules/pure-leaf/index.js"), "export const ok = true;\n".repeat(200));
	writeFileSync(
		join(tmp, "package-lock.json"),
		JSON.stringify({
			packages: {
				"packages/desktop": { dependencies: { "pure-leaf": "1.0.0" } },
				"node_modules/pure-leaf": {},
			},
		}),
	);
}

async function runLayersAndDeltaCompatCheck(tmp: string): Promise<void> {
	const mod = (await import(BUILD_SCRIPT_URL)) as {
		buildCoreUpdate: (opts: Record<string, unknown>) => BuildResult & {
			readonly appTarballPath: string | null;
			readonly deltaTarballPath: string | null;
		};
	};
	const fixture = createRoundTripFixture(tmp);
	createSyntheticRepoWithDeps(tmp);
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const shellAbi = "electron-45-abi-150-ssh2-1.17.0";
	const nowMs = Date.parse("2026-12-09T02:00:00.000Z");
	const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
	const baseOpts = {
		...fixture,
		repoRoot: tmp,
		contractsDir: join(REPO_ROOT, "packages/contracts"),
		minShellVersion: "0.39.3",
		shellAbi,
		keyId: "v1",
		privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
		nowMs,
	};
	const v1 = mod.buildCoreUpdate({ ...baseOpts, outDir: join(tmp, "dist1"), version: "0.39.4" });
	writeFileSync(
		join(fixture.desktopOutDir, "main/core.js"),
		"export async function bootDroneCore() { return 2; }\n",
	);
	const v2 = mod.buildCoreUpdate({
		...baseOpts,
		outDir: join(tmp, "dist2"),
		version: "0.39.5",
		prevManifestPath: v1.manifestPath,
	});
	expect(v2.appTarballPath).toBeTruthy();
	expect(v2.deltaTarballPath).toBeTruthy();
	const rawManifest = readFileSync(v2.manifestPath);
	const parsed = JSON.parse(rawManifest.toString("utf8")) as Record<string, unknown>;
	expect(parsed.layers).toBeTruthy();
	expect(parsed.delta).toBeTruthy();

	const verifyOptions = {
		currentShellAbi: shellAbi,
		shellVersion: "0.39.3",
		highWaterSeq: 0,
		publicKeys: { v1: pubPem },
		nowMs: nowMs + 60_000,
	};
	const sig = readFileSync(v2.sigPath, "utf8");
	expect(verifySignedManifest(rawManifest, sig, verifyOptions).ok).toBe(true);
	const staged = stageVerifiedCoreTarball({
		baseDir: join(tmp, "userData/core-updates"),
		rawManifestBytes: rawManifest,
		sigBase64: sig,
		tarballBytes: readFileSync(v2.tarballPath),
		verifyOptions,
	});
	expect(staged.ok).toBe(true);
	if (staged.ok) expect(existsSync(join(staged.slotDir, "node_modules/pure-leaf/index.js"))).toBe(true);
}

async function runPrunedPdfjsSmoke(tmp: string, srcPdfjs: string): Promise<void> {
	const { isPrunedPdfjsPath } = (await import(DEPS_SCRIPT_URL)) as {
		isPrunedPdfjsPath: (rel: string) => boolean;
	};
	const destPdfjs = join(tmp, "pdfjs-dist");
	copyPrunedTree(srcPdfjs, tmp, "pdfjs-dist", isPrunedPdfjsPath);
	expect(existsSync(join(destPdfjs, "build"))).toBe(false);
	expect(existsSync(join(destPdfjs, "web"))).toBe(false);
	expect(existsSync(join(destPdfjs, "legacy/build/pdf.mjs"))).toBe(true);

	const workerMod = (await import(pathToFileURL(join(destPdfjs, "legacy/build/pdf.worker.mjs")).href)) as {
		WorkerMessageHandler: unknown;
	};
	(globalThis as Record<string, unknown>).pdfjsWorker = {
		WorkerMessageHandler: workerMod.WorkerMessageHandler,
	};
	const pdfMod = (await import(pathToFileURL(join(destPdfjs, "legacy/build/pdf.mjs")).href)) as {
		getDocument: (src: { data: Uint8Array; useWorkerFetch: boolean; isEvalSupported: boolean }) => {
			promise: Promise<{
				numPages: number;
				getPage: (n: number) => Promise<{
					getTextContent: () => Promise<{ items: Array<{ str?: string }> }>;
				}>;
			}>;
			destroy: () => Promise<void>;
		};
	};
	const task = pdfMod.getDocument({
		data: createMinimalPdfBytes("Hello Drone PDF"),
		useWorkerFetch: false,
		isEvalSupported: false,
	});
	const doc = await task.promise;
	expect(doc.numPages).toBe(1);
	const page = await doc.getPage(1);
	const text = (await page.getTextContent()).items.map((item) => item.str ?? "").join("");
	expect(text).toContain("Hello Drone PDF");
	await task.destroy();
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

	it("verifies v0.39.3 shell compatibility for manifests with layers, delta, and slot node_modules", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "drone-t900-compat-"));
		try {
			await runLayersAndDeltaCompatCheck(tmp);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("loads pruned pdfjs-dist legacy build and parses a minimal PDF document", async () => {
		const srcPdfjs = join(REPO_ROOT, "packages/desktop/extension-packages/node_modules/pdfjs-dist");
		if (!existsSync(srcPdfjs)) return;
		const tmp = mkdtempSync(join(tmpdir(), "drone-pdfjs-smoke-"));
		try {
			await runPrunedPdfjsSmoke(tmp, srcPdfjs);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});
