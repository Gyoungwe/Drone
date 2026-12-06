import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkAsarHygiene, findForbiddenAsarEntries, listAsarFiles } from "./check-release-asar.mjs";

function buildFakeAsar(headerObj) {
	const json = Buffer.from(JSON.stringify(headerObj), "utf8");
	const preamble = Buffer.alloc(16);
	preamble.writeUInt32LE(4, 0);
	preamble.writeUInt32LE(json.length + 8, 4);
	preamble.writeUInt32LE(json.length + 4, 8);
	preamble.writeUInt32LE(json.length, 12);
	return Buffer.concat([preamble, json]);
}

test("findForbiddenAsarEntries flags leaked dirs, sourcemaps, declarations, and foreign pi-tui native binaries", () => {
	const found = findForbiddenAsarEntries(
		[
			"out/main/index.js",
			"out/renderer/index.html",
			"node_modules/ws/index.js",
			"node_modules/@earendil-works/pi-tui/native/darwin/prebuilds/darwin-arm64/darwin-platform.node",
			"node_modules/@earendil-works/pi-tui/native/win32/prebuilds/win32-x64/win32-platform.node",
			"plugin-runtime/darwin-arm64/node",
			"extension-packages/tarballs/a.tgz",
			"pi-packages/node_modules/a/index.js",
			"bundled-preset/preset.json",
			"resources/icon.png",
			"src/renderer/src/main.tsx",
			"out/main/index.js.map",
			"node_modules/ws/index.d.ts",
			"node_modules/ws/index.d.mts",
			"node_modules/ws/index.d.cts",
		],
		"mac",
	);
	assert.deepEqual(found, [
		"node_modules/@earendil-works/pi-tui/native/win32/prebuilds/win32-x64/win32-platform.node",
		"plugin-runtime/darwin-arm64/node",
		"extension-packages/tarballs/a.tgz",
		"pi-packages/node_modules/a/index.js",
		"bundled-preset/preset.json",
		"resources/icon.png",
		"src/renderer/src/main.tsx",
		"out/main/index.js.map",
		"node_modules/ws/index.d.ts",
		"node_modules/ws/index.d.mts",
		"node_modules/ws/index.d.cts",
	]);
});

test("listAsarFiles rejects truncated ASAR header payloads", async () => {
	const dir = await mkdtemp(join(tmpdir(), "asar-truncated-test-"));
	try {
		const truncatedPath = join(dir, "truncated.asar");
		const preamble = Buffer.alloc(16);
		preamble.writeUInt32LE(4, 0);
		preamble.writeUInt32LE(108, 4);
		preamble.writeUInt32LE(104, 8);
		preamble.writeUInt32LE(100, 12);
		await writeFile(truncatedPath, Buffer.concat([preamble, Buffer.from('{"files":', "utf8")]));
		await assert.rejects(() => listAsarFiles(truncatedPath), /truncated ASAR header/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("checkAsarHygiene passes clean archives and fails leaked ones", async () => {
	const dir = await mkdtemp(join(tmpdir(), "asar-hygiene-test-"));
	try {
		const cleanPath = join(dir, "clean.asar");
		await writeFile(
			cleanPath,
			buildFakeAsar({
				files: {
					"package.json": { size: 10, offset: "0" },
					out: { files: { main: { files: { "index.js": { size: 20, offset: "10" } } } } },
				},
			}),
		);
		assert.deepEqual(await listAsarFiles(cleanPath), ["package.json", "out/main/index.js"]);
		const okChecks = [];
		await checkAsarHygiene(cleanPath, "test:clean", (id, status, detail) =>
			okChecks.push({ id, status, detail }),
		);
		assert.equal(okChecks.length, 1);
		assert.equal(okChecks[0].status, "PASS");

		const badPath = join(dir, "bad.asar");
		await writeFile(
			badPath,
			buildFakeAsar({
				files: {
					"plugin-runtime": { files: { node: { size: 10, offset: "0" } } },
				},
			}),
		);
		const badChecks = [];
		await checkAsarHygiene(badPath, "test:bad", (id, status, detail) =>
			badChecks.push({ id, status, detail }),
		);
		assert.equal(badChecks.length, 1);
		assert.equal(badChecks[0].status, "FAIL");
		assert.match(badChecks[0].detail, /plugin-runtime\/node/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
