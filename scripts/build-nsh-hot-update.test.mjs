import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildNshHotUpdate, deriveNshSeqFromSemver } from "./build-nsh-hot-update.mjs";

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
			version: "0.40.2",
			keyId: "v1",
			sourceDir,
			outDir,
			minShellVersion: "0.40.0",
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
		assert.equal(parsed.version, "0.40.2");
		assert.equal(parsed.seq, 40_002);
		assert.equal(parsed.keyId, "v1");
		assert.equal(parsed.minShellVersion, "0.40.0");
		assert.equal(parsed.bundle.filename, "drone-nsh-core-0.40.2.tgz");
		assert.equal(parsed.notes, "Hotfix release");

		// Valid Ed25519 signature verifies
		assert.equal(verify(null, rawManifest, publicKeyPem, Buffer.from(sigBase64, "base64")), true);

		// Tampered manifest fails Ed25519 verification
		const tampered = Buffer.from(rawManifest.toString("utf8").replace("0.40.2", "0.40.3"), "utf8");
		assert.equal(verify(null, tampered, publicKeyPem, Buffer.from(sigBase64, "base64")), false);

		// Wrong key fails Ed25519 verification
		const otherKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
		assert.equal(verify(null, rawManifest, otherKey, Buffer.from(sigBase64, "base64")), false);
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
});
