import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { archiveIdentity, checkPreset, sha256, stagePreset } from "./stage-preset.mjs";

const script = fileURLToPath(new URL("./stage-preset.mjs", import.meta.url));

function tarball(entries) {
	const blocks = [];
	for (const { path, body = "", type = "0" } of entries) {
		const data = Buffer.from(body);
		const header = Buffer.alloc(512);
		header.write(path, 0, 100, "utf8");
		header.write("0000644\0", 100, 8, "ascii");
		header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
		header.write(type, 156, 1, "ascii");
		header.fill(32, 148, 156);
		const checksum = header.reduce((sum, byte) => sum + byte, 0);
		header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
	}
	return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

const packed = (name, version, extra = []) =>
	tarball([{ path: "package/package.json", body: JSON.stringify({ name, version }) }, ...extra]);

function fixture(packages, bytes) {
	const root = mkdtempSync(join(tmpdir(), "drone-stage-preset-"));
	mkdirSync(join(root, "tarballs"));
	for (const [file, data] of Object.entries(bytes)) writeFileSync(join(root, "tarballs", file), data);
	const manifest = join(root, "preset.manifest.json");
	writeFileSync(manifest, JSON.stringify({ presetId: "starter", presetVersion: "1.0.0", packages }));
	return { root, manifest, out: join(root, "bundled-preset") };
}

function withFixture(packages, bytes, run) {
	const state = fixture(packages, bytes);
	try {
		run(state);
	} finally {
		rmSync(state.root, { recursive: true, force: true });
	}
}

test("stages preset.json and verified archives, then checks the output", () => {
	const suite = packed("@fixture/suite", "1.2.0");
	const packages = [
		{ name: "@fixture/suite", version: "1.2.0", tarball: "tarballs/suite.tgz", sha256: sha256(suite) },
	];
	withFixture(packages, { "suite.tgz": suite }, ({ manifest, out }) => {
		const preset = stagePreset(manifest, out);
		assert.deepEqual(preset, {
			version: 1,
			presetId: "starter",
			presetVersion: "1.0.0",
			packages: [
				{
					name: "@fixture/suite",
					version: "1.2.0",
					archive: "fixture-suite-1.2.0.tgz",
					sha256: sha256(suite),
				},
			],
		});
		assert.deepEqual(readdirSync(out).sort(), ["fixture-suite-1.2.0.tgz", "preset.json"]);
		assert.deepEqual(readFileSync(join(out, "fixture-suite-1.2.0.tgz")), suite);
		assert.deepEqual(checkPreset(manifest, out), preset);
		writeFileSync(join(out, "extra.tgz"), "x");
		assert.throws(() => checkPreset(manifest, out), /unexpected files/u);
		rmSync(join(out, "extra.tgz"));
		writeFileSync(join(out, "fixture-suite-1.2.0.tgz"), "tampered");
		assert.throws(() => checkPreset(manifest, out), /differs/u);
	});
});

test("refuses an archive whose identity or digest does not match the manifest", () => {
	const wrong = packed("@fixture/suite", "9.9.9");
	const cases = [
		[{ name: "@fixture/suite", version: "1.2.0", tarball: "tarballs/a.tgz" }, /identity/u],
		[
			{ name: "@fixture/suite", version: "9.9.9", tarball: "tarballs/a.tgz", sha256: "0".repeat(64) },
			/SHA-256/u,
		],
		[{ name: "../escape", version: "9.9.9", tarball: "tarballs/a.tgz" }, /invalid package name/u],
	];
	for (const [entry, pattern] of cases) {
		withFixture([entry], { "a.tgz": wrong }, ({ manifest, out }) => {
			assert.throws(() => stagePreset(manifest, out), pattern);
			assert.throws(() => readdirSync(out), { code: "ENOENT" });
		});
	}
});

test("refuses archives with links or paths outside the package", () => {
	for (const extra of [
		{ path: "package/link", type: "2" },
		{ path: "package/../escape", body: "x" },
		{ path: "/tmp/escape", body: "x" },
	]) {
		assert.throws(
			() => archiveIdentity(packed("@fixture/suite", "1.0.0", [extra])),
			/unsafe path|not allowed/u,
		);
	}
});

test("the CLI stages, checks and reports failures with a non-zero exit", () => {
	const suite = packed("plain-plugin", "0.1.0");
	const packages = [{ name: "plain-plugin", version: "0.1.0", tarball: "tarballs/plain.tgz" }];
	withFixture(packages, { "plain.tgz": suite }, ({ manifest, out }) => {
		const run = (...args) =>
			spawnSync(process.execPath, [script, manifest, "--out", out, ...args], { encoding: "utf8" });
		const check = run("--check");
		assert.equal(check.status, 1);
		assert.match(check.stderr, /has no preset\.json/u);
		const staged = run();
		assert.equal(staged.status, 0, staged.stderr);
		assert.deepEqual(JSON.parse(staged.stdout), {
			ok: true,
			check: false,
			out,
			presetId: "starter",
			packages: 1,
		});
		assert.equal(run("--check").status, 0);
	});
});
