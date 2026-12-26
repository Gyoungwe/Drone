import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findBundleProblems, generateProtocolBundle } from "./sync-nsh-protocol.mjs";

const SCRIPT = fileURLToPath(new URL("./sync-nsh-protocol.mjs", import.meta.url));

test("generated NSH protocol bundle is self-contained", () => {
	const bundle = generateProtocolBundle();
	assert.deepEqual(findBundleProblems(bundle), []);
	assert.match(bundle, /interface NshRpcV0403Methods[\s\S]*?NshKnowledgeRpcMethods/);
	for (const method of [
		"literature.pageMetrics",
		"literature.annotations.list",
		"literature.annotations.create",
		"literature.annotations.update",
		"literature.annotations.delete",
		"literature.annotations.exportToVault",
	]) {
		assert.match(bundle, new RegExp(`"${method.replaceAll(".", "\\.")}"`));
	}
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

test("CRLF checkout generates LF and --check accepts equivalent line endings", (t) => {
	const root = mkdtempSync(join(tmpdir(), "nsh-protocol-crlf-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const source = new URL("../packages/contracts/src/nsh-protocol/", import.meta.url);
	const contracts = join(root, "packages", "contracts", "src", "nsh-protocol");
	mkdirSync(contracts, { recursive: true });
	for (const file of readdirSync(source).filter((name) => name.endsWith(".ts"))) {
		const text = readFileSync(new URL(file, source), "utf8");
		writeFileSync(join(contracts, file), text.replaceAll(/\r?\n/g, "\r\n"));
	}
	mkdirSync(join(root, "scripts"));
	for (const file of ["sync-nsh-protocol.mjs", "is-main-module.mjs"]) {
		copyFileSync(new URL(file, import.meta.url), join(root, "scripts", file));
	}
	const script = join(root, "scripts", "sync-nsh-protocol.mjs");
	const target = join(root, "src", "client", "protocol.generated.ts");
	mkdirSync(join(root, "src", "client"), { recursive: true });
	const bundle = generateProtocolBundle(contracts);
	const check = () =>
		spawnSync(process.execPath, [script, "--target", root, "--check"], {
			encoding: "utf8",
		});
	for (const ending of ["\r\n", "\r"]) {
		const current = bundle.replaceAll(/\r?\n/g, ending);
		writeFileSync(target, current);
		const result = check();
		assert.equal(result.status, 0, result.stderr);
		assert.equal(readFileSync(target, "utf8"), current);
	}
	assert.ok(!bundle.includes("\r"));
	writeFileSync(target, `${bundle}// drift\r\n`);
	assert.equal(check().status, 1);
});
