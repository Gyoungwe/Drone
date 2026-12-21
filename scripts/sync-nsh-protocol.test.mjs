import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findBundleProblems, generateProtocolBundle } from "./sync-nsh-protocol.mjs";

const SCRIPT = fileURLToPath(new URL("./sync-nsh-protocol.mjs", import.meta.url));

test("generated NSH protocol bundle is self-contained", () => {
	assert.deepEqual(findBundleProblems(generateProtocolBundle()), []);
});

test("bundle problems flag sibling references and unlisted modules", () => {
	const dir = mkdtempSync(join(tmpdir(), "nsh-protocol-test-"));
	try {
		writeFileSync(join(dir, "frames.ts"), "");
		writeFileSync(join(dir, "types-new.ts"), "");
		writeFileSync(join(dir, "index.ts"), "");
		const problems = findBundleProblems('export type { A } from "./types-memory.ts";\n', dir);
		assert.equal(problems.length, 2);
		assert.match(problems[0], /line 1: relative reference from "\.\/types-memory\.ts"/);
		assert.match(problems[1], /types-new\.ts is not listed in ORDERED_MODULES/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--self-check exits 0 without a drone-nsh checkout", () => {
	const result = spawnSync(process.execPath, [SCRIPT, "--self-check"], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /self-contained/);
});
