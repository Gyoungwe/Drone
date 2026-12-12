import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, verify } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildCoreUpdate, deriveSeqFromSemver } from "./build-core-update.mjs";
import { isPrunedPdfjsPath, verifySlotDependencyClosure } from "./lib/core-update-deps.mjs";

function createFixtureInputs(root) {
	const desktopOutDir = join(root, "out");
	const extensionPackagesDir = join(root, "ext/node_modules");
	const contractsDir = join(root, "contracts");
	mkdirSync(join(contractsDir, "src"), { recursive: true });
	writeFileSync(join(contractsDir, "package.json"), JSON.stringify({ name: "@gyoungwe/drone-contracts" }));
	writeFileSync(join(contractsDir, "src/index.ts"), "export {};");
	const harnessDir = join(root, "harness");
	const piPackageDir = join(root, "pi-sdk");
	mkdirSync(join(desktopOutDir, "main"), { recursive: true });
	mkdirSync(join(desktopOutDir, "preload"), { recursive: true });
	mkdirSync(join(desktopOutDir, "renderer/assets"), { recursive: true });
	mkdirSync(join(extensionPackagesDir, "@gyoungwe/demo-ext/dist"), { recursive: true });
	mkdirSync(join(extensionPackagesDir, "@gyoungwe/demo-ext/tests"), { recursive: true });
	mkdirSync(join(harnessDir, "src"), { recursive: true });
	mkdirSync(join(harnessDir, "skills"), { recursive: true });
	mkdirSync(join(piPackageDir, "docs"), { recursive: true });

	writeFileSync(join(desktopOutDir, "main/core.js"), "export async function bootDroneCore() {}\n");
	writeFileSync(join(desktopOutDir, "preload/index.cjs"), "module.exports = {};\n");
	writeFileSync(join(desktopOutDir, "preload/pdf-render.cjs"), "module.exports = {};\n");
	writeFileSync(join(desktopOutDir, "renderer/index.html"), "<!doctype html><title>Drone</title>\n");
	writeFileSync(join(desktopOutDir, "renderer/pdf-render.html"), "<!doctype html><title>PDF</title>\n");
	writeFileSync(join(desktopOutDir, "renderer/assets/app.js"), "console.log('ok');\n");
	writeFileSync(join(desktopOutDir, "renderer/assets/app.js.map"), "{}");
	writeFileSync(
		join(extensionPackagesDir, "@gyoungwe/demo-ext/package.json"),
		'{"name":"@gyoungwe/demo-ext"}\n',
	);
	writeFileSync(join(extensionPackagesDir, "@gyoungwe/demo-ext/dist/index.js"), "export const x = 1;\n");
	writeFileSync(
		join(extensionPackagesDir, "@gyoungwe/demo-ext/dist/index.d.ts"),
		"export const x: number;\n",
	);
	writeFileSync(join(extensionPackagesDir, "@gyoungwe/demo-ext/tests/ignored.test.js"), "test();\n");
	writeFileSync(join(harnessDir, "package.json"), '{"name":"@gyoungwe/drone-harness"}\n');
	writeFileSync(join(harnessDir, "src/index.ts"), "export const harness = true;\n");
	writeFileSync(join(harnessDir, "skills/README.md"), "# skills\n");
	writeFileSync(join(piPackageDir, "package.json"), '{"name":"@earendil-works/pi-coding-agent"}\n');
	writeFileSync(join(piPackageDir, "docs/guide.md"), "# guide\n");

	return { desktopOutDir, extensionPackagesDir, harnessDir, contractsDir, piPackageSourceDir: piPackageDir };
}

test("deriveSeqFromSemver produces strictly monotonic integers", () => {
	assert.equal(deriveSeqFromSemver("0.39.1"), 39001);
	assert.equal(deriveSeqFromSemver("0.39.2"), 39002);
	assert.ok(deriveSeqFromSemver("0.39.2") > deriveSeqFromSemver("0.39.1"));
	assert.ok(deriveSeqFromSemver("1.0.0") > deriveSeqFromSemver("0.99.99"));
	assert.throws(() => deriveSeqFromSemver("not-a-semver"), /Invalid semver/);
});

test("buildCoreUpdate signs manifest, skips noise, and produces deterministic tarballs", () => {
	const tmp = mkdtempSync(join(tmpdir(), "drone-t896b-test-"));
	try {
		const inputs = createFixtureInputs(tmp);
		const pair = generateKeyPairSync("ed25519");
		const privPem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		const pubPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
		const privB64 = Buffer.from(privPem, "utf8").toString("base64");
		const nowMs = Date.parse("2026-12-09T00:00:00.000Z");

		const out1 = join(tmp, "out1");
		const out2 = join(tmp, "out2");
		const r1 = buildCoreUpdate({
			...inputs,
			includeNodeModules: false,
			outDir: out1,
			version: "0.39.2",
			minShellVersion: "0.39.1",
			shellAbi: "electron-45-abi-150-ssh2-1.17.0",
			privateKeyPem: privB64,
			nowMs,
		});
		const r2 = buildCoreUpdate({
			...inputs,
			includeNodeModules: false,
			outDir: out2,
			version: "0.39.2",
			minShellVersion: "0.39.1",
			shellAbi: "electron-45-abi-150-ssh2-1.17.0",
			privateKeyPem: privPem,
			nowMs,
		});

		assert.ok(existsSync(r1.tarballPath));
		assert.ok(existsSync(r1.manifestPath));
		assert.ok(existsSync(r1.sigPath));
		assert.deepEqual(readFileSync(r1.tarballPath), readFileSync(r2.tarballPath));
		assert.equal(r1.manifest.seq, 39002);
		assert.equal(r1.manifest.asset.filename, "drone-core-0.39.2.tgz");
		assert.equal(r1.manifest.files["renderer/assets/app.js.map"], undefined);
		const demo = "extension-packages/node_modules/@gyoungwe/demo-ext";
		for (const file of ["dist/index.d.ts", "tests/ignored.test.js"])
			assert.equal(r1.manifest.files[`${demo}/${file}`], undefined);
		assert.ok(r1.manifest.files["main/core.js"]);
		assert.ok(r1.manifest.files["harness-package/node_modules/@gyoungwe/drone-harness/src/index.ts"]);
		assert.ok(r1.manifest.files["harness-package/node_modules/@gyoungwe/drone-contracts/src/index.ts"]);
		assert.ok(
			!Object.keys(r1.manifest.files).some((file) => file.startsWith("harness-package/node_modules/@drone/")),
		);
		assert.ok(r1.manifest.files["pi-package/docs/guide.md"]);

		const rawManifest = readFileSync(r1.manifestPath);
		const sigBuf = Buffer.from(readFileSync(r1.sigPath, "utf8").trim(), "base64");
		assert.equal(sigBuf.length, 64);
		assert.equal(verify(null, rawManifest, pubPem, sigBuf), true);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("buildCoreUpdate fails closed when input contains a forbidden .node file", () => {
	const tmp = mkdtempSync(join(tmpdir(), "drone-t896b-node-"));
	try {
		const inputs = createFixtureInputs(tmp);
		writeFileSync(join(inputs.extensionPackagesDir, "@gyoungwe/demo-ext/native.node"), "binary");
		assert.throws(
			() =>
				buildCoreUpdate({
					...inputs,
					includeNodeModules: false,
					outDir: join(tmp, "out"),
					version: "0.39.2",
					shellAbi: "electron-45-abi-150-ssh2-1.17.0",
					dryRunEphemeralKey: true,
				}),
			/Forbidden file extension/,
		);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("buildCoreUpdate fails closed when input contains a symlink", () => {
	const tmp = mkdtempSync(join(tmpdir(), "drone-t896b-sym-"));
	try {
		const inputs = createFixtureInputs(tmp);
		symlinkSync(
			join(inputs.desktopOutDir, "main/core.js"),
			join(inputs.desktopOutDir, "renderer/assets/escape.js"),
		);
		assert.throws(
			() =>
				buildCoreUpdate({
					...inputs,
					includeNodeModules: false,
					outDir: join(tmp, "out"),
					version: "0.39.2",
					shellAbi: "electron-45-abi-150-ssh2-1.17.0",
					dryRunEphemeralKey: true,
				}),
			/Symlink forbidden/,
		);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

function inputFlags(inputs) {
	return Object.entries({
		"--desktop-out-dir": inputs.desktopOutDir,
		"--extension-packages-dir": inputs.extensionPackagesDir,
		"--contracts-dir": inputs.contractsDir,
		"--harness-dir": inputs.harnessDir,
		"--pi-package-dir": inputs.piPackageSourceDir,
	}).flat();
}

test("buildCoreUpdate CLI works with --dry-run-ephemeral-key and rejects missing key", () => {
	const tmp = mkdtempSync(join(tmpdir(), "drone-t896b-cli-"));
	try {
		const inputs = createFixtureInputs(tmp);
		const outDir = join(tmp, "cli-out");
		const stdout = execFileSync(
			process.execPath,
			[
				"scripts/build-core-update.mjs",
				...inputFlags(inputs),
				"--no-include-node-modules",
				"--out-dir",
				outDir,
				"--version",
				"0.39.2",
				"--shell-abi",
				"electron-45-abi-150-ssh2-1.17.0",
				"--dry-run-ephemeral-key",
			],
			{ encoding: "utf8" },
		);
		const parsed = JSON.parse(stdout);
		assert.equal(parsed.ok, true);
		assert.equal(parsed.version, "0.39.2");
		assert.equal(parsed.seq, 39002);
		assert.ok(existsSync(join(outDir, "drone-core-0.39.2.tgz")));
		const cliManifest = JSON.parse(readFileSync(join(outDir, "core-manifest.json"), "utf8"));
		assert.equal(cliManifest.minShellVersion, "0.39.3");

		assert.throws(
			() =>
				buildCoreUpdate({
					...inputs,
					includeNodeModules: false,
					outDir: join(tmp, "no-key"),
					version: "0.39.2",
					shellAbi: "electron-45-abi-150-ssh2-1.17.0",
					privateKeyPem: "",
				}),
			/Missing signing key/,
		);

		// Fail closed if main/core.js references shared ./chunks/*
		writeFileSync(
			join(inputs.desktopOutDir, "main/core.js"),
			'import { x } from "./chunks/slots-abc.js"; export async function bootDroneCore() { return x; }\n',
		);
		assert.throws(
			() =>
				buildCoreUpdate({
					...inputs,
					includeNodeModules: false,
					outDir: join(tmp, "chunk-fail"),
					version: "0.39.2",
					shellAbi: "electron-45-abi-150-ssh2-1.17.0",
					dryRunEphemeralKey: true,
				}),
			/shared \.\/chunks\//,
		);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

function setupLayersFixture(tmp, inputs) {
	const files = {
		"packages/desktop/package.json": '{"name":"@drone/desktop","version":"0.39.4"}\n',
		"packages/backend/resources/compute-runner/runner.py": "# runner\n",
		"packages/backend/resources/compute-runner/__pycache__/runner.pyc": "bin",
		"packages/backend/resources/laya-worker/laya-local-worker.mjs": "export {};\n",
		"node_modules/@huggingface/tokenizers/package.json": '{"name":"@huggingface/tokenizers"}\n',
		"node_modules/@huggingface/tokenizers/dist/tokenizers.mjs": "export {};\n",
		"node_modules/@earendil-works/pi-tui/package.json": '{"name":"@earendil-works/pi-tui"}\n',
		"node_modules/@earendil-works/pi-tui/index.js": "module.exports = {};\n",
		"node_modules/@earendil-works/pi-tui/native/darwin/p.node": "native",
		"node_modules/quickjs-wasi/package.json": '{"name":"quickjs-wasi"}\n',
		"node_modules/quickjs-wasi/quickjs.wasm": "wasm",
		"node_modules/quickjs-wasi/extensions/url/url.so": "so",
		"node_modules/dep-a/package.json": '{"name":"dep-a","dependencies":{"dep-b":"1.0.0"}}\n',
		"node_modules/dep-a/index.js": "export const a = 1;\n".repeat(400),
		"node_modules/dep-b/package.json": '{"name":"dep-b"}\n',
		"node_modules/dep-b/index.js": "export const b = 2;\n",
		"package-lock.json": JSON.stringify({
			packages: {
				"packages/desktop": {
					dependencies: {
						"dep-a": "1.0.0",
						"@earendil-works/pi-tui": "1.0.0",
						"quickjs-wasi": "1.0.0",
						ssh2: "1.0.0",
					},
				},
				"node_modules/dep-a": { dependencies: { "dep-b": "1.0.0" } },
				"node_modules/dep-b": {},
				"node_modules/@earendil-works/pi-tui": {},
				"node_modules/quickjs-wasi": {},
				"node_modules/ssh2": {},
			},
		}),
	};
	for (const [rel, content] of Object.entries(files)) {
		mkdirSync(join(tmp, rel, ".."), { recursive: true });
		writeFileSync(join(tmp, rel), content);
	}
	for (const p of [
		"pdfjs-dist/package.json",
		"pdfjs-dist/LICENSE",
		"pdfjs-dist/legacy/build/pdf.mjs",
		"pdfjs-dist/legacy/build/pdf.worker.mjs",
		"pdfjs-dist/legacy/build/pdf.min.mjs",
		"pdfjs-dist/legacy/build/pdf.renderer.mjs",
		"pdfjs-dist/build/pdf.mjs",
		"pdfjs-dist/web/viewer.mjs",
		"pdfjs-dist/types/pdf.d.ts",
		"pdfjs-dist/cmaps/Adobe-GB1-UCS2.bcmap",
	]) {
		const full = join(inputs.extensionPackagesDir, p);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, `// ${p}\n`);
	}
}

test("buildCoreUpdate prunes pdfjs-dist, bundles closed node_modules, layers, delta, and resources", () => {
	const tmp = mkdtempSync(join(tmpdir(), "drone-t900-layers-"));
	try {
		const inputs = createFixtureInputs(tmp);
		setupLayersFixture(tmp, inputs);
		const v1 = buildCoreUpdate({
			...inputs,
			repoRoot: tmp,
			outDir: join(tmp, "dist-v1"),
			version: "0.39.4",
			shellAbi: "electron-45-abi-150-ssh2-1.17.0",
			dryRunEphemeralKey: true,
		});
		assert.ok(v1.appTarballPath && existsSync(v1.appTarballPath));
		assert.equal(v1.deltaTarballPath, null);
		assert.ok(v1.manifest.layers?.depsSha256);
		assert.equal(v1.manifest.layers?.app.filename, "drone-core-app-0.39.4.tgz");
		assert.equal(v1.manifest.files["extension-packages/node_modules/pdfjs-dist/build/pdf.mjs"], undefined);
		assert.equal(v1.manifest.files["extension-packages/node_modules/pdfjs-dist/web/viewer.mjs"], undefined);
		assert.equal(
			v1.manifest.files["extension-packages/node_modules/pdfjs-dist/legacy/build/pdf.min.mjs"],
			undefined,
		);
		assert.ok(v1.manifest.files["extension-packages/node_modules/pdfjs-dist/legacy/build/pdf.mjs"]);
		assert.ok(v1.manifest.files["extension-packages/node_modules/pdfjs-dist/cmaps/Adobe-GB1-UCS2.bcmap"]);
		assert.ok(v1.manifest.files["compute-runner/runner.py"]);
		assert.equal(v1.manifest.files["compute-runner/__pycache__/runner.pyc"], undefined);
		assert.ok(!v1.manifest.files["laya-worker/laya-local-worker.mjs"]);
		assert.ok(!v1.manifest.files["laya-worker/node_modules/@huggingface/tokenizers/dist/tokenizers.mjs"]);
		assert.ok(v1.manifest.files["node_modules/dep-a/index.js"]);
		assert.ok(v1.manifest.files["node_modules/dep-b/index.js"]);
		assert.equal(v1.manifest.files["node_modules/ssh2/package.json"], undefined);
		assert.equal(v1.manifest.files["node_modules/@earendil-works/pi-tui/native/darwin/p.node"], undefined);
		assert.equal(v1.manifest.files["node_modules/quickjs-wasi/extensions/url/url.so"], undefined);

		writeFileSync(
			join(inputs.desktopOutDir, "main/core.js"),
			"export async function bootDroneCore() { return 2; }\n",
		);
		const v2 = buildCoreUpdate({
			...inputs,
			repoRoot: tmp,
			outDir: join(tmp, "dist-v2"),
			version: "0.39.5",
			shellAbi: "electron-45-abi-150-ssh2-1.17.0",
			prevManifestPath: v1.manifestPath,
			dryRunEphemeralKey: true,
		});
		assert.ok(v2.deltaTarballPath && existsSync(v2.deltaTarballPath));
		assert.equal(v2.manifest.delta?.fromVersion, "0.39.4");
		assert.equal(v2.manifest.delta?.fromSeq, 39004);
		assert.equal(v2.manifest.delta?.fromAssetSha256, v1.manifest.asset.sha256);
		assert.ok(v2.deltaTarballBytes < v2.appTarballBytes);

		const sameVer = buildCoreUpdate({
			...inputs,
			repoRoot: tmp,
			outDir: join(tmp, "dist-v2-rerun"),
			version: "0.39.5",
			shellAbi: "electron-45-abi-150-ssh2-1.17.0",
			prevManifestPath: v2.manifestPath,
			dryRunEphemeralKey: true,
		});
		assert.equal(sameVer.deltaTarballPath, null);
		assert.equal(sameVer.manifest.delta, undefined);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test("isPrunedPdfjsPath and verifySlotDependencyClosure enforce safety invariants", () => {
	assert.equal(isPrunedPdfjsPath("pdfjs-dist/build/pdf.mjs"), true);
	assert.equal(isPrunedPdfjsPath("pdfjs-dist/legacy/build/pdf.mjs"), false);
	assert.equal(isPrunedPdfjsPath("pdfjs-dist/legacy/build/pdf.worker.mjs"), false);
	assert.equal(isPrunedPdfjsPath("pdfjs-dist/legacy/build/pdf.min.mjs"), true);
	assert.throws(
		() =>
			verifySlotDependencyClosure(
				new Map([
					[
						"node_modules/orphan/package.json",
						Buffer.from('{"name":"orphan","dependencies":{"missing-dep":"1.0.0"}}'),
					],
				]),
			),
		/Slot node_modules closure incomplete.*missing-dep/,
	);
});
