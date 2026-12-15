import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { checkEntries, STAGE_NPM_CI_ARGS, sumFor, verifyStaged } from "./stage-extension-packages.mjs";

const HASH = "a".repeat(64);

/** A minimal npm-style tarball (ustar, `package/` root) of the given files. */
function tgz(files) {
	const blocks = [];
	for (const [path, text] of Object.entries(files)) {
		const body = Buffer.from(text);
		const header = Buffer.alloc(512);
		header.write(`package/${path}`, 0);
		header.write("0000644\0", 100);
		header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
		header.write("0", 156);
		header.write("ustar\0" + "00", 257);
		blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
	}
	return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

test("SHA256SUMS must list the asset exactly once", () => {
	assert.equal(sumFor(`${HASH}  gyoungwe-pi-core-1.0.0.tgz\n`, "gyoungwe-pi-core-1.0.0.tgz"), HASH);
	assert.throws(() => sumFor(`${HASH}  other.tgz\n`, "gyoungwe-pi-core-1.0.0.tgz"), /exactly once/);
	assert.throws(() => sumFor(`${HASH}  x.tgz\n${"b".repeat(64)}  x.tgz\n`, "x.tgz"), /exactly once/);
});

test("allows the agy provider only in lab-tools and status.readonly only in pi-fastbrain", () => {
	const entries = ["./dist/index.readonly.mjs", "./dist/agy.provider.mjs"];
	checkEntries("@gyoungwe/pi-lab-tools", entries);
	assert.throws(() => checkEntries("@gyoungwe/pi-core", entries), /outside/);
	assert.throws(() => checkEntries("@gyoungwe/pi-lab-tools", entries.slice(1)), /no read-only entry/);
	checkEntries("@gyoungwe/pi-fastbrain", ["./dist/index.mjs", "./dist/status.readonly.mjs"]);
	assert.throws(() => checkEntries("@gyoungwe/pi-core", ["./dist/status.readonly.mjs"]), /outside/);
});

test("entry filter keeps only the main and read-only dist entries and requires the read-only one", () => {
	checkEntries("p", ["./dist/index.mjs", "./dist/index.readonly.mjs"]);
	checkEntries("p", ["./dist/extension.mjs", "./dist/index.readonly.mjs"]);
	checkEntries("p", ["./dist/index.readonly.mjs"]);
	assert.throws(() => checkEntries("p", ["./dist/index.mjs"]), /no read-only entry/);
	assert.throws(() => checkEntries("p", ["./dist/index.readonly.mjs", "./suite.mjs"]), /outside/);
	assert.throws(() => checkEntries("p", []), /declares no pi.extensions/);
});

function fixture(t, { version = "1.0.0", tamper = false, link = false, stale = false, extra = false } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "drone-ext-stage-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const asset = "gyoungwe-pi-x-1.0.0.tgz";
	mkdirSync(join(dir, "tarballs"));
	const entry = "export default () => {};\n";
	const manifest = (v) => JSON.stringify({ version: v, pi: { extensions: ["./dist/index.readonly.mjs"] } });
	const tarball = tgz({ "package.json": manifest("1.0.0"), "dist/index.readonly.mjs": entry });
	writeFileSync(join(dir, "tarballs", asset), tarball);
	const sha256 = createHash("sha256")
		.update(tamper ? "other" : tarball)
		.digest("hex");
	writeFileSync(
		join(dir, "extensions.lock.json"),
		JSON.stringify({
			repo: "o/r",
			commit: "c",
			packages: { "@gyoungwe/pi-x": { version: "1.0.0", tag: "pi-x-v1.0.0", asset, sha256 } },
		}),
	);
	writeFileSync(
		join(dir, "package.json"),
		JSON.stringify({ dependencies: { "@gyoungwe/pi-x": `file:tarballs/${asset}` } }),
	);
	const pkg = join(dir, "node_modules", "@gyoungwe", "pi-x");
	mkdirSync(join(pkg, "dist"), { recursive: true });
	// `stale`: an install from another build of the same version (e.g. a local npm pack).
	writeFileSync(join(pkg, "dist", "index.readonly.mjs"), stale ? "export default () => 1;\n" : entry);
	writeFileSync(join(pkg, "package.json"), manifest(version));
	if (extra) writeFileSync(join(pkg, "dist", "added.mjs"), "export {};\n");
	if (link) symlinkSync(pkg, join(dir, "node_modules", "loop"), "junction");
	return dir;
}

test("verifies a staged tree against the lock and refuses drift, tampering and symlinks", (t) => {
	assert.deepEqual(verifyStaged(fixture(t)), { "@gyoungwe/pi-x": "1.0.0" });
	assert.throws(() => verifyStaged(fixture(t, { version: "1.0.1" })), /locked 1\.0\.0/);
	assert.throws(() => verifyStaged(fixture(t, { tamper: true })), /locked SHA-256/);
	assert.throws(() => verifyStaged(fixture(t, { link: true })), /symlinks/);
	assert.throws(
		() => verifyStaged(fixture(t, { stale: true })),
		/differs from its locked tarball: dist\/index\.readonly\.mjs/,
	);
	assert.throws(
		() => verifyStaged(fixture(t, { extra: true })),
		/outside its locked tarball: dist\/added\.mjs/,
	);
	assert.ok(readFileSync(new URL("../extension-packages/extensions.lock.json", import.meta.url)));
});

test("the release build steps can call gh: staging the locked assets needs GH_TOKEN in Actions", () => {
	const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
	const hostBundle = readFileSync(new URL("./build-nsh-host-bundle.mjs", import.meta.url), "utf8");
	assert.match(hostBundle, /extension-packages\/node_modules/);
	assert.match(hostBundle, /stage:extension-packages/);
	const stageSteps = workflow
		.split(/\n\s+- name: /u)
		.filter((block) => block.includes("npm run stage:extension-packages"));
	assert.ok(stageSteps.length >= 3, "release.yml stages extension packages in validate, macOS, and Windows");
	for (const step of stageSteps) {
		assert.match(
			step,
			/\n\s+env:\n(?:\s+[^\n]+\n)*?\s+GH_TOKEN: \$\{\{ (?:secrets\.GITHUB_TOKEN|github\.token) \}\}/u,
		);
	}
});

test("staging npm ci omits dev and optional dependencies (skips unused @napi-rs/canvas native binaries)", () => {
	assert.ok(STAGE_NPM_CI_ARGS.includes("--omit=dev"));
	assert.ok(STAGE_NPM_CI_ARGS.includes("--omit=optional"));
	assert.ok(STAGE_NPM_CI_ARGS.includes("--ignore-scripts"));
});
