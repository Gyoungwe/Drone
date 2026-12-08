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

function createFixtureInputs(root) {
	const desktopOutDir = join(root, "out");
	const extensionPackagesDir = join(root, "ext/node_modules");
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

	return { desktopOutDir, extensionPackagesDir, harnessDir, piPackageSourceDir: piPackageDir };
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
			outDir: out1,
			version: "0.39.2",
			minShellVersion: "0.39.1",
			shellAbi: "electron-45-abi-150-ssh2-1.17.0",
			privateKeyPem: privB64,
			nowMs,
		});
		const r2 = buildCoreUpdate({
			...inputs,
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
		assert.equal(
			r1.manifest.files["extension-packages/node_modules/@gyoungwe/demo-ext/dist/index.d.ts"],
			undefined,
		);
		assert.equal(
			r1.manifest.files["extension-packages/node_modules/@gyoungwe/demo-ext/tests/ignored.test.js"],
			undefined,
		);
		assert.ok(r1.manifest.files["main/core.js"]);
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

test("buildCoreUpdate CLI works with --dry-run-ephemeral-key and rejects missing key", () => {
	const tmp = mkdtempSync(join(tmpdir(), "drone-t896b-cli-"));
	try {
		const inputs = createFixtureInputs(tmp);
		const outDir = join(tmp, "cli-out");
		const stdout = execFileSync(
			process.execPath,
			[
				"scripts/build-core-update.mjs",
				"--desktop-out-dir",
				inputs.desktopOutDir,
				"--extension-packages-dir",
				inputs.extensionPackagesDir,
				"--harness-dir",
				inputs.harnessDir,
				"--pi-package-dir",
				inputs.piPackageSourceDir,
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
		assert.equal(cliManifest.minShellVersion, "0.39.1");

		assert.throws(
			() =>
				buildCoreUpdate({
					...inputs,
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
