import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseSha256Sums, renderHomebrewCask } from "./generate-homebrew-cask.mjs";

const SAMPLE_ARM = "a".repeat(64);
const SAMPLE_X64 = "b".repeat(64);

test("renderHomebrewCask produces valid Ruby cask stanza with dual-arch SHA-256 and caveats", () => {
	const rb = renderHomebrewCask({
		version: "v0.39.0",
		arm64Sha256: SAMPLE_ARM,
		x64Sha256: SAMPLE_X64,
	});
	assert.match(rb, /cask "drone" do/);
	assert.match(rb, /arch arm: "arm64", intel: "x64"/);
	assert.match(rb, /version "0\.39\.0"/);
	assert.match(rb, new RegExp(`sha256 arm:\\s+"${SAMPLE_ARM}"`));
	assert.match(rb, new RegExp(`intel:\\s+"${SAMPLE_X64}"`));
	assert.match(rb, /depends_on macos: :ventura/);
	assert.doesNotMatch(rb, /">= :ventura"/);
	assert.match(rb, /xattr -cr \/Applications\/Drone\.app/);
});

test("renderHomebrewCask rejects invalid version, Ruby injection, or invalid SHA-256", () => {
	assert.throws(() => renderHomebrewCask({ version: "bad", arm64Sha256: SAMPLE_ARM, x64Sha256: SAMPLE_X64 }));
	assert.throws(() =>
		renderHomebrewCask({
			version: '0.39.0"; system("id") #',
			arm64Sha256: SAMPLE_ARM,
			x64Sha256: SAMPLE_X64,
		}),
	);
	assert.throws(() =>
		renderHomebrewCask({ version: "0.39.0#{1+1}", arm64Sha256: SAMPLE_ARM, x64Sha256: SAMPLE_X64 }),
	);
	assert.throws(() =>
		renderHomebrewCask({ version: "0.39.0\nputs 1", arm64Sha256: SAMPLE_ARM, x64Sha256: SAMPLE_X64 }),
	);
	assert.throws(() => renderHomebrewCask({ version: "0.39.0", arm64Sha256: "short", x64Sha256: SAMPLE_X64 }));
	assert.throws(() =>
		renderHomebrewCask({ version: "0.39.0", arm64Sha256: "z".repeat(64), x64Sha256: SAMPLE_X64 }),
	);
});

test("CLI computes SHA-256 from --dist-dir and writes valid Casks/drone.rb", async () => {
	const dir = await mkdtemp(join(tmpdir(), "drone-cask-test-"));
	try {
		const armBytes = Buffer.from("fake-arm64-dmg-payload");
		const x64Bytes = Buffer.from("fake-x64-dmg-payload");
		await writeFile(join(dir, "drone-mac-arm64.dmg"), armBytes);
		await writeFile(join(dir, "drone-mac-x64.dmg"), x64Bytes);
		const outPath = join(dir, "Casks", "drone.rb");

		execFileSync(
			process.execPath,
			["scripts/generate-homebrew-cask.mjs", "--version", "0.39.0", "--dist-dir", dir, "--out", outPath],
			{ stdio: "pipe" },
		);

		const rendered = await readFile(outPath, "utf8");
		const expectedArm = createHash("sha256").update(armBytes).digest("hex");
		const expectedX64 = createHash("sha256").update(x64Bytes).digest("hex");
		assert.ok(rendered.includes(expectedArm));
		assert.ok(rendered.includes(expectedX64));
		assert.match(rendered, /depends_on macos: :ventura/);
		assert.doesNotMatch(rendered, /">= :ventura"/);
		if (process.platform !== "win32") {
			execFileSync("ruby", ["-c", outPath], { stdio: "pipe" });
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("renderHomebrewCask supports arm64-only single-architecture mode and auto-detection", async () => {
	const rb = renderHomebrewCask({
		version: "0.39.5",
		arm64Sha256: SAMPLE_ARM,
		arm64Only: true,
	});
	assert.match(rb, /version "0\.39\.5"/);
	assert.match(rb, new RegExp(`sha256 "${SAMPLE_ARM}"`));
	assert.match(rb, /drone-mac-arm64\.dmg/);
	assert.match(rb, /depends_on arch: :arm64/);
	assert.doesNotMatch(rb, /intel:/);
	assert.match(rb, /xattr -cr \/Applications\/Drone\.app/);

	const dir = await mkdtemp(join(tmpdir(), "drone-cask-arm64-only-"));
	try {
		const armBytes = Buffer.from("arm64-only-dmg-payload");
		await writeFile(join(dir, "drone-mac-arm64.dmg"), armBytes);
		const outPath = join(dir, "Casks", "drone.rb");
		execFileSync(
			process.execPath,
			["scripts/generate-homebrew-cask.mjs", "--version", "0.39.5", "--dist-dir", dir, "--out", outPath],
			{ stdio: "pipe" },
		);
		const rendered = await readFile(outPath, "utf8");
		const expectedArm = createHash("sha256").update(armBytes).digest("hex");
		assert.ok(rendered.includes(expectedArm));
		assert.match(rendered, /depends_on arch: :arm64/);
		assert.doesNotMatch(rendered, /intel:/);
		if (process.platform !== "win32") {
			execFileSync("ruby", ["-c", outPath], { stdio: "pipe" });
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("parseSha256Sums rejects duplicate, malformed, and unsafe SHA256SUMS entries", () => {
	assert.throws(
		() => parseSha256Sums(`${SAMPLE_ARM}  drone-mac-arm64.dmg\n${SAMPLE_X64}  drone-mac-arm64.dmg\n`),
		/Duplicate SHA256SUMS/,
	);
	assert.throws(() => parseSha256Sums("not-a-valid-line"), /Invalid SHA256SUMS/);
	assert.throws(() => parseSha256Sums(`${SAMPLE_ARM}  ../evil.dmg`), /Unsafe filename/);
});
