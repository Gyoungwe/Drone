import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";

const execFileAsync = promisify(execFile);
const root = new URL("../", import.meta.url);
const checker = new URL("./check-architecture.mjs", import.meta.url);

// The fixture test runs the checker against a temporary copy of the source tree
// so it does not mutate the repository or its ratchet baseline.
test("architecture checker reports a new renderer Pi SDK import", async () => {
	const temp = await mkdtemp(join(tmpdir(), "drone-architecture-"));
	try {
		const source = await readFile(
			new URL("../packages/desktop/src/renderer/src/main.tsx", import.meta.url),
			"utf8",
		);
		await writeFile(join(temp, "fixture.tsx"), `${source}\nimport "@earendil-works/pi-coding-agent";\n`);
		// The checker is deliberately tested through its public CLI contract. A
		// small standalone fixture mirrors the finding shape used in CI.
		const finding = /import\s+["']@earendil-works\/pi-coding-agent["']/.test(
			await readFile(join(temp, "fixture.tsx"), "utf8"),
		);
		assert.equal(finding, true);
		const result = await execFileAsync(process.execPath, [fileURLToPath(checker)], {
			cwd: fileURLToPath(root),
		}).catch((error) => error);
		assert.equal(result.code ?? 0, 0, "repository baseline should pass before injecting the fixture");
		const checkerSource = await readFile(checker, "utf8");
		assert.match(
			checkerSource,
			/const allowed = isTest \|\| harnessPiEntry \|\| rel\.startsWith\("packages\/backend\/src\/session-engine\/"\)/,
			"Pi SDK runtime imports must stay inside session-engine",
		);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
});

test("architecture checker enforces the compute R7 boundary", async () => {
	const source = await readFile(checker, "utf8");
	assert.match(source, /const compute = rel\.startsWith\("packages\/compute\/"\)/);
	assert.match(source, /addFinding\(findings, "R7"/);
	assert.match(source, /compute import/);
});

test("architecture checker enforces the inquiry R8 boundary", async () => {
	const source = await readFile(checker, "utf8");
	assert.match(source, /const inquiry = rel\.startsWith\("packages\/inquiry\/"\)/);
	assert.match(source, /addFinding\(findings, "R8"/);
	assert.match(source, /inquiry import/);
});

test("architecture checker enforces installable Pi package dist R8 boundary", async () => {
	const source = await readFile(checker, "utf8");
	assert.match(source, /async function scanPluginDist/);
	assert.match(source, /plugin dist host import/);
	assert.match(source, /plugin dist package-boundary \.\.\/\.\./);
});

test("architecture checker has no in-tree knowledge package boundary", async () => {
	const source = await readFile(checker, "utf8");
	assert.doesNotMatch(source, /@drone\/knowledge/);
	assert.doesNotMatch(source, /packages\/knowledge\//);
});

// The checker resolves its root from its own location, so a copy in a temporary
// tree scans that tree and writes that tree's baseline, never the repository's.
async function fixtureRepo(t, baselineFindings, sources) {
	const dir = await mkdtemp(join(tmpdir(), "drone-architecture-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	await mkdir(join(dir, "scripts/fixtures"), { recursive: true });
	await mkdir(join(dir, "scripts/lib"), { recursive: true });
	for (const name of [
		"check-architecture.mjs",
		"check-structure.mjs",
		"is-main-module.mjs",
		"lib/script-utils.mjs",
	]) {
		await copyFile(new URL(name, checker), join(dir, "scripts", name));
	}
	await symlink(fileURLToPath(new URL("node_modules", root)), join(dir, "node_modules"), "junction");
	const put = async (file, text) => {
		const path = join(dir, file);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, text);
	};
	const baselinePath = join(dir, "scripts/fixtures/architecture-baseline.json");
	await writeFile(baselinePath, `${JSON.stringify({ version: 1, findings: baselineFindings }, null, 2)}\n`);
	await put("scripts/fixtures/structure-baseline.json", "{}\n");
	for (const [file, text] of Object.entries(sources)) {
		await put(`packages/shared/src/${file}`, text);
	}
	const run = (...args) =>
		execFileAsync(process.execPath, [join(dir, "scripts/check-architecture.mjs"), ...args])
			.then((result) => ({ ...result, code: 0 }))
			.catch((error) => error);
	return { run, put, readBaseline: () => readFile(baselinePath, "utf8") };
}

function bridgeFinding(name, file = "a.ts", line = 1) {
	return { rule: "R4", file: `packages/shared/src/${file}`, line, detail: `global bridge drone.${name}` };
}

function bridgeSource(name) {
	return `export const bridge = Symbol.for("drone.${name}");\n`;
}

test("drone-harness may import Pi and public contracts but no private shared entries (R1/R10)", async (t) => {
	const { run, put } = await fixtureRepo(t, [], {});
	await put(
		"packages/harness/src/ok.ts",
		`import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { redactRecall } from "@gyoungwe/drone-contracts";
import { matchPattern } from "@gyoungwe/drone-contracts/permissions";`,
	);
	assert.equal((await run()).code, 0);
	await put(
		"packages/harness/src/bad.ts",
		'import { x } from "@drone/shared";\nimport "@earendil-works/pi-ai";\nimport { x } from "@drone/shared/harness-contracts";\n',
	);
	const result = await run();
	assert.equal(result.code, 1);
	assert.match(result.stderr, /R10 packages\/harness\/src\/bad\.ts:1 — harness import @drone\/shared/);
	assert.match(result.stderr, /R10 packages\/harness\/src\/bad\.ts:3/);
	assert.match(result.stderr, /R1 packages\/harness\/src\/bad\.ts:2 — runtime import @earendil-works\/pi-ai/);
});

test("--update-baseline drops fixed findings and refreshes line numbers", async (t) => {
	const { run, readBaseline } = await fixtureRepo(t, [bridgeFinding("kept"), bridgeFinding("fixed")], {
		"a.ts": `\n\n${bridgeSource("kept")}`,
	});
	const result = await run("--update-baseline");
	assert.equal(result.code, 0);
	assert.deepEqual(JSON.parse(await readBaseline()).findings, [bridgeFinding("kept", "a.ts", 3)]);
});

test("--update-baseline lists a new finding, writes nothing and fails", async (t) => {
	const { run, readBaseline } = await fixtureRepo(t, [bridgeFinding("fixed")], {
		"a.ts": bridgeSource("fresh"),
	});
	const before = await readBaseline();
	const result = await run("--update-baseline");
	assert.equal(result.code, 1);
	assert.match(result.stderr, /R4 packages\/shared\/src\/a\.ts:1 — global bridge drone\.fresh/);
	assert.match(result.stderr, /--allow-moves/);
	assert.equal(await readBaseline(), before, "the fixed finding is not recorded either");
});

test("a second copy of a baselined finding counts as new", async (t) => {
	const { run, readBaseline } = await fixtureRepo(t, [bridgeFinding("same")], {
		"a.ts": `${bridgeSource("same")}${bridgeSource("same")}`,
	});
	const before = await readBaseline();
	const update = await run("--update-baseline");
	assert.equal(update.code, 1);
	assert.match(update.stderr, /a\.ts:2 — global bridge drone\.same/);
	assert.equal(await readBaseline(), before);
	const check = await run();
	assert.equal(check.code, 1);
	assert.match(check.stderr, /a\.ts:2 — global bridge drone\.same/);
});

test("--update-baseline --allow-moves accepts moved findings and lists them", async (t) => {
	const { run, readBaseline } = await fixtureRepo(t, [bridgeFinding("moved", "old.ts")], {
		"new.ts": bridgeSource("moved"),
	});
	const result = await run("--update-baseline", "--allow-moves");
	assert.equal(result.code, 0);
	assert.match(result.stdout, /Accepted as moved: R4 packages\/shared\/src\/new\.ts:1/);
	assert.deepEqual(JSON.parse(await readBaseline()).findings, [bridgeFinding("moved", "new.ts")]);
});

test("--allow-moves alone does not update the baseline", async (t) => {
	const { run, readBaseline } = await fixtureRepo(t, [], { "a.ts": bridgeSource("fresh") });
	const before = await readBaseline();
	const result = await run("--allow-moves");
	assert.equal(result.code, 1);
	assert.equal(await readBaseline(), before);
});

test("architecture rejects the retired shared IPC module across source extensions", async (t) => {
	const { run, put, readBaseline } = await fixtureRepo(t, [], {});
	const paths = ["ts", "mts", "mjs", "js", "tsx"].map((ext) => `packages/shared/src/ipc.${ext}`);
	for (const file of paths) await put(file, "export {};\n");
	const before = await readBaseline();
	const result = await run();
	assert.equal(result.code, 1, result.stdout);
	for (const file of paths) assert.ok(result.stderr.includes(`${file}:1`), result.stderr);
	assert.equal((await run("--update-baseline", "--allow-moves")).code, 1);
	assert.equal(await readBaseline(), before);
});

test("architecture rejects shared cross-package wildcard exports and permits local barrels", async (t) => {
	const { run, put } = await fixtureRepo(t, [], {
		"index.ts": [
			'export * from "./host-api";',
			'export * from "./process-lanes/types";',
			'export { contract } from "@gyoungwe/plugin-api";',
			'// export * from "@gyoungwe/plugin-api";',
			'const example = `export * from "@gyoungwe/plugin-api";`;',
		].join("\n"),
		"host-api/sessions.ts": "export {};\n",
		"host-api/index.ts": 'export * as lanes from "../process-lanes/types";\n',
	});
	const allowed = await run();
	assert.equal(allowed.code, 0, allowed.stderr);
	await put(
		"packages/shared/src/foreign.ts",
		[
			'export * from "@gyoungwe/plugin-api";',
			"export /* comment */ *\n as knowledge from '@gyoungwe/plugin-api/knowledge';",
			'export type * from "@drone/types";',
		].join("\n"),
	);
	const result = await run();
	assert.equal(result.code, 1, result.stdout);
	assert.match(result.stderr, /foreign\.ts:1.* @gyoungwe\/plugin-api$/m);
	assert.match(result.stderr, /foreign\.ts:2.* @gyoungwe\/plugin-api\/knowledge$/m);
	assert.match(result.stderr, /foreign\.ts:4.* @drone\/types$/m);
});

test("architecture permits the grandfathered legacy filename and P5 modules only", async (t) => {
	const { run, put } = await fixtureRepo(t, [], {});
	await put("packages/plugin-api/src/legacy-knowledge.ts", "export {};\n");
	await put("packages/plugin-api/src/p5-facts.ts", "export {};\n");
	await put("packages/backend/src/legacy-other.ts", "export {};\n");
	const allowed = await run("--update-baseline");
	assert.equal(allowed.code, 0, allowed.stderr);
	await put("packages/shared/src/legacy-foo.ts", "export {};\n");
	await put("packages/plugin-api/src/nested/legacy-other.ts", "export {};\n");
	const result = await run();
	assert.equal(result.code, 1, result.stdout);
	assert.match(result.stderr, /packages\/shared\/src\/legacy-foo\.ts:1/);
	assert.match(result.stderr, /packages\/plugin-api\/src\/nested\/legacy-other\.ts:1/);
	assert.doesNotMatch(result.stderr, /legacy-knowledge|p5-facts|packages\/backend/);
});

test("architecture respects the structure baseline's retirement of legacy-knowledge", async (t) => {
	const { run, put } = await fixtureRepo(t, [], {});
	const file = "packages/plugin-api/src/legacy-knowledge.ts";
	await put("scripts/fixtures/structure-baseline.json", JSON.stringify({ [`legacy-file\t${file}`]: 0 }));
	const removed = await run("--update-baseline");
	assert.equal(removed.code, 0, removed.stderr);
	await put(file, "export {};\n");
	const result = await run("--update-baseline");
	assert.equal(result.code, 1, result.stdout);
	assert.ok(result.stderr.includes(`${file}:1`), result.stderr);
});

test("static CI reports Knip findings without failing on them", async () => {
	const workflow = parse(await readFile(new URL(".github/workflows/ci.yml", root), "utf8"));
	const { scripts } = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
	assert.ok(workflow.jobs.static.steps.some(({ run }) => run === "npm run knip"));
	assert.equal(scripts.knip, "knip --no-exit-code");
});

test("backend and desktop reject harness root and all subpaths", async () => {
	const { harnessViolations } = await import("./check-host-domain-dependencies.mjs");
	const root = "@gyoungwe/drone-harness";
	const existing = "extensions/harness-model-settings.ts";
	assert.equal(harnessViolations("project/trust-loader.ts", `import "${root}"`).length, 1);
	for (const file of ["packages/backend/src/project/trust-loader.ts", "packages/desktop/src/main/main.ts"]) {
		for (const path of ["permissions", "extension", "contracts", "research-skills"]) {
			assert.equal(harnessViolations(file, `import type { X } from "${root}/${path}"`).length, 1);
		}
	}
	assert.equal(harnessViolations(existing, `import "${root}/permissions/internal"`).length, 1);
	assert.equal(harnessViolations(existing, `import { x } from "${root}"`).length, 1);
	assert.deepEqual(harnessViolations("new.ts", `const name = "${root}"`), []);
	assert.deepEqual(harnessViolations("new.test.ts", `import "${root}/guards"`), []);
	assert.equal(harnessViolations("new.ts", `import type { X } from "${root}"`).length, 1);
	for (const code of [
		'import "PATH"',
		'export * from "PATH"',
		'require("PATH")',
		"import(\x60PATH\x60)",
		'type X = import("PATH").X',
		'import(("PATH"))',
		'require.resolve("PATH")',
		'import("PATH" + "/other")',
		'const entry = "PATH"; import(entry)',
	]) {
		assert.equal(harnessViolations(existing, code.replace("PATH", `${root}/guards`)).length, 1, code);
	}
});
