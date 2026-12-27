import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildNshHotUpdate, compareSemverBasic, deriveNshSeqFromSemver } from "./build-nsh-hot-update.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

test("deriveNshSeqFromSemver converts semver monotonically", () => {
	assert.equal(deriveNshSeqFromSemver("0.40.1"), 40_001);
	assert.equal(deriveNshSeqFromSemver("v1.2.3"), 1_002_003);
	assert.ok(deriveNshSeqFromSemver("0.40.2") > deriveNshSeqFromSemver("0.40.1"));
	assert.throws(() => deriveNshSeqFromSemver("not-semver"));
});

test("buildNshHotUpdate packages, signs with Ed25519, verifies cleanly, and detects tampering", () => {
	const workDir = mkdtempSync(join(tmpdir(), "drone-nsh-hot-build-"));
	try {
		const sourceDir = join(workDir, "src");
		const outDir = join(workDir, "out");
		mkdirSync(join(sourceDir, "nested"), { recursive: true });
		writeFileSync(join(sourceDir, "index.mjs"), 'export const version = "0.40.2";\n');
		writeFileSync(join(sourceDir, "nested", "worker.js"), "console.log('ready');\n");
		// Forbidden binary extension must be skipped
		writeFileSync(join(sourceDir, "native.node"), Buffer.from([0x7f, 0x45, 0x4c, 0x46]));

		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

		const result = buildNshHotUpdate({
			version: "0.43.0",
			keyId: "v1",
			sourceDir,
			outDir,
			notes: "Hotfix release",
			privateKeyPem,
		});

		assert.equal(result.fileCount, 2);
		assert.ok(existsSync(result.tarballPath));
		assert.ok(existsSync(result.manifestPath));
		assert.ok(existsSync(result.sigPath));

		const rawManifest = readFileSync(result.manifestPath);
		const sigBase64 = readFileSync(result.sigPath, "utf8").trim();
		const parsed = JSON.parse(rawManifest.toString("utf8"));

		assert.equal(parsed.schemaVersion, 1);
		assert.equal(parsed.version, "0.43.0");
		assert.equal(parsed.seq, 43_000);
		assert.equal(parsed.keyId, "v1");
		assert.equal(parsed.minShellVersion, "0.43.0");
		assert.equal(parsed.bundle.filename, "drone-nsh-core-0.43.0.tgz");
		assert.equal(parsed.notes, "Hotfix release");

		// Valid Ed25519 signature verifies
		assert.equal(verify(null, rawManifest, publicKeyPem, Buffer.from(sigBase64, "base64")), true);

		// Tampered manifest fails Ed25519 verification
		const tampered = Buffer.from(rawManifest.toString("utf8").replace("0.43.0", "0.43.1"), "utf8");
		assert.equal(verify(null, tampered, publicKeyPem, Buffer.from(sigBase64, "base64")), false);

		// Wrong key fails Ed25519 verification
		const otherKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
		assert.equal(verify(null, rawManifest, otherKey, Buffer.from(sigBase64, "base64")), false);
		assert.equal(parsed.entry, undefined);
		assert.equal(parsed.entrySha256, undefined);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
});

test("buildNshHotUpdate signs entry and entrySha256 when nsh-host.mjs is present", () => {
	const workDir = mkdtempSync(join(tmpdir(), "drone-nsh-hot-entry-"));
	try {
		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
		const entryBytes = Buffer.from("console.log('host-entry');\n");
		const entrySha256 = sha256(entryBytes);

		const srcFull = join(workDir, "src-full");
		mkdirSync(srcFull, { recursive: true });
		writeFileSync(join(srcFull, "nsh-host.mjs"), entryBytes);
		writeFileSync(
			join(srcFull, "host-manifest.json"),
			JSON.stringify({ schemaVersion: 1, entry: "nsh-host.mjs", entrySha256 }),
		);
		const resFull = buildNshHotUpdate({
			version: "0.40.2",
			minShellVersion: "0.40.0",
			sourceDir: srcFull,
			outDir: join(workDir, "out-full"),
			privateKeyPem,
		});
		const rawFull = readFileSync(resFull.manifestPath);
		const parsedFull = JSON.parse(rawFull.toString("utf8"));
		assert.equal(parsedFull.entry, "nsh-host.mjs");
		assert.equal(parsedFull.entrySha256, entrySha256);
		assert.equal(verify(null, rawFull, publicKeyPem, Buffer.from(resFull.sigBase64, "base64")), true);

		const srcEntryOnly = join(workDir, "src-entry-only");
		mkdirSync(srcEntryOnly, { recursive: true });
		writeFileSync(join(srcEntryOnly, "nsh-host.mjs"), entryBytes);
		const resEntryOnly = buildNshHotUpdate({
			version: "0.40.2",
			minShellVersion: "0.40.0",
			sourceDir: srcEntryOnly,
			outDir: join(workDir, "out-entry-only"),
			privateKeyPem,
		});
		assert.equal(resEntryOnly.manifest.entry, "nsh-host.mjs");
		assert.equal(resEntryOnly.manifest.entrySha256, entrySha256);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
});

test("buildNshHotUpdate blocks build when host-manifest.json is tampered or invalid", () => {
	const workDir = mkdtempSync(join(tmpdir(), "drone-nsh-hot-tamper-"));
	try {
		const { privateKey } = generateKeyPairSync("ed25519");
		const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		const entryBytes = Buffer.from("console.log('host-entry');\n");
		const entrySha256 = sha256(entryBytes);
		const srcDir = join(workDir, "src");
		mkdirSync(srcDir, { recursive: true });
		writeFileSync(join(srcDir, "nsh-host.mjs"), entryBytes);

		const runBuild = () =>
			buildNshHotUpdate({
				version: "0.40.2",
				minShellVersion: "0.40.0",
				sourceDir: srcDir,
				outDir: join(workDir, "out"),
				privateKeyPem,
			});

		writeFileSync(
			join(srcDir, "host-manifest.json"),
			JSON.stringify({ schemaVersion: 1, entry: "nsh-host.mjs", entrySha256: "0".repeat(64) }),
		);
		assert.throws(runBuild, /SHA-256 mismatch/);

		writeFileSync(
			join(srcDir, "host-manifest.json"),
			JSON.stringify({ schemaVersion: 1, entry: "other.mjs", entrySha256 }),
		);
		assert.throws(runBuild, /Invalid host-manifest\.json/);

		writeFileSync(
			join(srcDir, "host-manifest.json"),
			JSON.stringify({ schemaVersion: 1, entry: "nsh-host.mjs", entrySha256: entrySha256.toUpperCase() }),
		);
		assert.throws(runBuild, /Invalid host-manifest\.json/);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
});

test("buildNshHotUpdate supports --channel rolling, --commit-sha, and --ui-dir", () => {
	const workDir = mkdtempSync(join(tmpdir(), "drone-nsh-hot-rolling-"));
	try {
		const sourceDir = join(workDir, "src");
		const uiDir = join(workDir, "ui");
		const outDir = join(workDir, "out");
		mkdirSync(sourceDir, { recursive: true });
		mkdirSync(join(uiDir, "assets"), { recursive: true });
		writeFileSync(join(sourceDir, "nsh-host.mjs"), "export const v = 'rolling';\n");
		const nshcBytes = Buffer.from("QUICKJS_BYTECODE_PAYLOAD", "utf8");
		writeFileSync(join(uiDir, "bundle.nshc"), nshcBytes);
		writeFileSync(join(uiDir, "app.json"), '{"name":"Drone"}\n');
		writeFileSync(join(uiDir, "capabilities.json"), "{}\n");
		writeFileSync(join(uiDir, "assets", "logo.txt"), "drone\n");

		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

		const result = buildNshHotUpdate({
			version: "0.43.0",
			seq: 1_765_800_123,
			channel: "rolling",
			commitSha: "A1B2C3D4E5F6",
			sourceDir,
			uiDir,
			outDir,
			privateKeyPem,
		});

		assert.equal(result.manifest.channel, "rolling");
		assert.equal(result.manifest.minShellVersion, "0.43.0");
		assert.equal(result.manifest.commitSha, "a1b2c3d4e5f6");
		assert.equal(result.manifest.bundle.filename, "drone-nsh-core-0.43.0-seq1765800123.tgz");
		assert.equal(result.manifest.uiBundle.filename, "drone-ui-bundle-0.43.0-seq1765800123.tar.gz");
		assert.equal(result.manifest.uiBundle.bundleSha256, sha256(nshcBytes));
		assert.ok(result.uiTarballPath && existsSync(result.uiTarballPath));
		assert.equal(
			verify(null, readFileSync(result.manifestPath), publicKeyPem, Buffer.from(result.sigBase64, "base64")),
			true,
		);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
});

test("buildNshHotUpdate supports --ui-nshpkg and --ui-build alongside legacy --ui-dir", () => {
	const workDir = mkdtempSync(join(tmpdir(), "drone-nsh-hot-nshpkg-"));
	try {
		const sourceDir = join(workDir, "src");
		const uiDir = join(workDir, "ui");
		const outDir = join(workDir, "out");
		const nshpkgPath = join(workDir, "signed.nshpkg");
		mkdirSync(sourceDir, { recursive: true });
		mkdirSync(uiDir, { recursive: true });
		writeFileSync(join(sourceDir, "nsh-host.mjs"), "export const v = 'dual';\n");
		writeFileSync(join(uiDir, "bundle.nshc"), "LEGACY_UI");
		writeFileSync(join(uiDir, "app.json"), '{"name":"Drone","version":"0.43.0"}\n');
		writeFileSync(join(uiDir, "capabilities.json"), "{}\n");
		const pkgBytes = Buffer.from("NSHPKG_TEST_CONTENT", "utf8");
		writeFileSync(nshpkgPath, pkgBytes);

		const result = buildNshHotUpdate({
			version: "0.43.0",
			seq: 1_798_000_001,
			channel: "rolling",
			sourceDir,
			uiDir,
			uiNshpkg: nshpkgPath,
			uiBuild: 1_798_000_001,
			outDir,
			dryRunEphemeralKey: true,
		});
		assert.equal(result.manifest.uiPackage.filename, "drone-ui-bundle-0.43.0-seq1798000001.nshpkg");
		assert.equal(result.manifest.uiPackage.sha256, sha256(pkgBytes));
		assert.equal(result.manifest.uiPackage.bytes, pkgBytes.byteLength);
		assert.equal(result.manifest.uiPackage.build, 1_798_000_001);
		assert.ok(result.uiPackagePath && existsSync(result.uiPackagePath));
		assert.equal(result.manifest.uiBundle.filename, "drone-ui-bundle-0.43.0-seq1798000001.tar.gz");

		for (const badBuild of [0x1_0000_0000, "0123", "0x10", "1e5", "", -1]) {
			assert.throws(
				() =>
					buildNshHotUpdate({
						version: "0.43.0",
						seq: 10,
						sourceDir,
						uiNshpkg: nshpkgPath,
						uiBuild: badBuild,
						outDir: join(workDir, "out-bad-build"),
						dryRunEphemeralKey: true,
					}),
				/Invalid --ui-build/,
			);
		}
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
});

test("compareSemverBasic enforces strict SemVer 2.0.0 prerelease, build metadata, and format boundaries", () => {
	assert.equal(compareSemverBasic("0.42.0", "0.42.1"), -1);
	assert.equal(compareSemverBasic("0.42.1", "0.42.1"), 0);
	assert.equal(compareSemverBasic("v0.42.1", "0.42.1"), 0);
	assert.equal(compareSemverBasic("0.42.2-beta.1", "0.42.2"), -1);
	assert.equal(compareSemverBasic("0.42.2-alpha.2", "0.42.2-alpha.10"), -1);
	assert.equal(compareSemverBasic("0.42.2-1", "0.42.2-alpha"), -1);
	assert.equal(compareSemverBasic("0.42.2+build.1", "0.42.2+build.2"), 0);
	assert.equal(compareSemverBasic("0.42.2-alpha.1+b1", "0.42.2-alpha.1+b2"), 0);
	for (const bad of [
		"01.2.3",
		"1.02.3",
		"1.2.03",
		"1.2.3-01",
		"1.2.3-alpha..1",
		"1.2.3-.alpha",
		"1.2.3-alpha.",
		"1.2.3+build..1",
		"vv0.42.1",
		"0.42",
		"",
		"not-semver",
	]) {
		assert.throws(() => compareSemverBasic(bad, "0.42.1"), /Invalid semver version/);
	}
});

test("buildNshHotUpdate rejects version below minShellVersion (P0 unconsumable manifest guard)", () => {
	const workDir = mkdtempSync(join(tmpdir(), "drone-nsh-hot-minshell-"));
	try {
		const sourceDir = join(workDir, "src");
		mkdirSync(sourceDir, { recursive: true });
		writeFileSync(join(sourceDir, "index.mjs"), "export const v = '0.42.0';\n");

		assert.throws(
			() =>
				buildNshHotUpdate({
					version: "0.42.1-alpha.1",
					minShellVersion: "0.42.1",
					sourceDir,
					outDir: join(workDir, "out-pre"),
					dryRunEphemeralKey: true,
				}),
			/below minShellVersion 0\.42\.1/,
		);
		assert.throws(
			() =>
				buildNshHotUpdate({
					version: "0.42.1-alpha..1",
					minShellVersion: "0.42.1",
					sourceDir,
					outDir: join(workDir, "out-badver"),
					dryRunEphemeralKey: true,
				}),
			/Invalid --version/,
		);
		assert.throws(
			() =>
				buildNshHotUpdate({
					version: "0.42.2",
					sourceDir,
					outDir: join(workDir, "out"),
					dryRunEphemeralKey: true,
				}),
			/below minShellVersion 0\.43\.0/,
		);

		const cli = spawnSync(
			process.execPath,
			[
				fileURLToPath(new URL("./build-nsh-hot-update.mjs", import.meta.url)),
				"--version",
				"0.42.0",
				"--min-shell-version",
				"0.42.1",
				"--source-dir",
				sourceDir,
				"--out-dir",
				join(workDir, "out-cli"),
				"--dry-run-ephemeral-key",
			],
			{ encoding: "utf8" },
		);
		assert.notEqual(cli.status, 0);
		assert.match(cli.stderr, /below minShellVersion 0\.42\.1/);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
});

test("buildNshHotUpdate rejects raw whitespace/newline and >64-char version inputs before trim", () => {
	const workDir = mkdtempSync(join(tmpdir(), "drone-nsh-hot-rawver-"));
	try {
		const sourceDir = join(workDir, "src");
		mkdirSync(sourceDir, { recursive: true });
		writeFileSync(join(sourceDir, "index.mjs"), "export const v = '0.42.1';\n");
		const over64 = `0.42.1-${"a".repeat(58)}`;
		assert.equal(over64.length, 65);
		for (const bad of ["1.2.3\n", " 1.2.3", over64]) {
			const run = (version, minShellVersion) =>
				buildNshHotUpdate({
					version,
					minShellVersion,
					sourceDir,
					outDir: join(workDir, "out"),
					dryRunEphemeralKey: true,
				});
			assert.throws(() => run(bad, "0.42.1"), /Invalid --version/);
			assert.throws(() => run("0.42.1", bad), /Invalid --min-shell-version/);
		}
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
});
