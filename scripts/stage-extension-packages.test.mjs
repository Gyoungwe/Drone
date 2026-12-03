import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkEntries, sumFor, verifyStaged } from "./stage-extension-packages.mjs";

const HASH = "a".repeat(64);

test("SHA256SUMS must list the asset exactly once", () => {
	assert.equal(sumFor(`${HASH}  gyoungwe-pi-core-1.0.0.tgz\n`, "gyoungwe-pi-core-1.0.0.tgz"), HASH);
	assert.throws(() => sumFor(`${HASH}  other.tgz\n`, "gyoungwe-pi-core-1.0.0.tgz"), /exactly once/);
	assert.throws(() => sumFor(`${HASH}  x.tgz\n${"b".repeat(64)}  x.tgz\n`, "x.tgz"), /exactly once/);
});

test("entry filter keeps only the main and read-only dist entries and requires the read-only one", () => {
	checkEntries("p", ["./dist/index.mjs", "./dist/index.readonly.mjs"]);
	checkEntries("p", ["./dist/index.readonly.mjs"]);
	assert.throws(() => checkEntries("p", ["./dist/index.mjs"]), /no read-only entry/);
	assert.throws(() => checkEntries("p", ["./dist/index.readonly.mjs", "./suite.mjs"]), /outside/);
	assert.throws(() => checkEntries("p", []), /declares no pi.extensions/);
});

function fixture(t, { version = "1.0.0", tamper = false, link = false } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "drone-ext-stage-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const asset = "gyoungwe-pi-x-1.0.0.tgz";
	mkdirSync(join(dir, "tarballs"));
	writeFileSync(join(dir, "tarballs", asset), "tarball bytes");
	const sha256 = createHash("sha256")
		.update(tamper ? "other" : "tarball bytes")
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
	writeFileSync(join(pkg, "dist", "index.readonly.mjs"), "export default () => {};\n");
	writeFileSync(
		join(pkg, "package.json"),
		JSON.stringify({ version, pi: { extensions: ["./dist/index.readonly.mjs"] } }),
	);
	if (link) symlinkSync(join(pkg, "package.json"), join(dir, "node_modules", "loop"));
	return dir;
}

test("verifies a staged tree against the lock and refuses drift, tampering and symlinks", (t) => {
	assert.deepEqual(verifyStaged(fixture(t)), { "@gyoungwe/pi-x": "1.0.0" });
	assert.throws(() => verifyStaged(fixture(t, { version: "1.0.1" })), /locked 1\.0\.0/);
	assert.throws(() => verifyStaged(fixture(t, { tamper: true })), /locked SHA-256/);
	assert.throws(() => verifyStaged(fixture(t, { link: true })), /symlinks/);
	assert.ok(
		readFileSync(new URL("../packages/desktop/extension-packages/extensions.lock.json", import.meta.url)),
	);
});

test("the release build step can call gh: staging the locked assets needs GH_TOKEN in Actions", () => {
	const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
	const desktop = JSON.parse(
		readFileSync(new URL("../packages/desktop/package.json", import.meta.url), "utf8"),
	);
	assert.match(desktop.scripts.dist, /stage-extension-packages\.mjs/);
	const step = workflow
		.split(/\n\s+- name: /u)
		.find((block) => block.includes("npm run dist -w packages/desktop"));
	assert.ok(step, "release.yml builds the desktop app");
	assert.match(
		step,
		/\n\s+env:\n[\s\S]*?\n\s+GH_TOKEN: \$\{\{ (?:secrets\.GITHUB_TOKEN|github\.token) \}\}/u,
	);
});
