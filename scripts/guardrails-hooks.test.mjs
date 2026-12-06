import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MWG_HOOK = join(REPO_ROOT, ".claude/hooks/modern-web-guidance-hook.mjs");
const ANTI_HOOK = join(REPO_ROOT, ".claude/hooks/anti-reinvent-hook.mjs");

const MWG_STUB_SRC = `import { readFileSync } from "node:fs";
import { resolve } from "node:path";
const [sub, relPath] = process.argv.slice(2);
if (sub === "--version") { process.stdout.write("1.0.0-stub\\n"); process.exit(0); }
if (sub !== "legacy-scan" || !relPath) { process.stdout.write('{"totalFindings":0,"guides":[]}\\n'); process.exit(0); }
const src = readFileSync(resolve(process.cwd(), relPath), "utf8");
const hit = src.includes("onKeyDown") && src.includes("Enter") && !src.includes("isComposing");
const out = hit ? { totalFindings: 1, guides: [{ guideId: "ime-safe-enter-submit", retrieveCommand: "modern-web-guidance retrieve ime-safe-enter-submit", rules: [{ ruleId: "enter-composing", findings: [{ line: 1, message: "Guard Enter with isComposing" }] }] }] } : { totalFindings: 0, guides: [] };
process.stdout.write(JSON.stringify(out) + "\\n");`;

const OXLINT_STUB_SRC = `import { readFileSync } from "node:fs";
import { resolve } from "node:path";
const args = process.argv.slice(2), files = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-c") { i++; continue; }
  if (!args[i].startsWith("-")) files.push(args[i]);
}
for (const file of files) {
  if (readFileSync(resolve(process.cwd(), file), "utf8").includes("new Date().getTime()")) {
    process.stdout.write(file + ": unicorn(prefer-date-now): Use Date.now()\\n");
    process.exit(1);
  }
}`;

const JSCPD_STUB_SRC = `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2), files = [], seen = new Map();
const state = { outDir: "", dup: null };
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--output") { state.outDir = args[++i] ?? ""; continue; }
  if (args[i] === "--config" || args[i] === "--reporters") { i++; continue; }
  if (!args[i].startsWith("-")) files.push(args[i]);
}
for (const file of files) {
  const text = readFileSync(file, "utf8"), lines = text.split("\\n").length;
  if (lines < 25) continue;
  const prev = seen.get(text);
  if (prev) { state.dup = { firstFile: { name: prev, start: 1, end: lines }, secondFile: { name: file, start: 1, end: lines }, lines, tokens: 120 }; break; }
  seen.set(text, file);
}
const report = state.dup ? { statistics: { total: { clones: 1 } }, duplicates: [state.dup] } : { statistics: { total: { clones: 0 } }, duplicates: [] };
writeFileSync(join(state.outDir, "jscpd-report.json"), JSON.stringify(report), "utf8");`;

const tempDirs = [];

function makeTempDir(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function minimalGitPath() {
	const gitExe = process.platform === "win32" ? "git.exe" : "git";
	const dirs = new Set();
	for (const entry of (process.env.PATH ?? "").split(delimiter)) {
		if (entry && existsSync(join(entry, gitExe))) {
			dirs.add(entry);
			break;
		}
	}
	if (dirs.size === 0) dirs.add(dirname(process.execPath));
	return [...dirs].join(delimiter);
}

function createHermeticEnv() {
	const stubDir = makeTempDir("drone-guard-stubs-");
	const emptyHome = makeTempDir("drone-guard-home-");
	const manifestsDir = join(stubDir, "manifests");
	mkdirSync(manifestsDir, { recursive: true });
	const mwgStub = join(stubDir, "mwg-stub.mjs");
	const oxlintStub = join(stubDir, "oxlint-stub.mjs");
	const jscpdStub = join(stubDir, "jscpd-stub.mjs");
	writeFileSync(mwgStub, `${MWG_STUB_SRC}\n`, "utf8");
	writeFileSync(oxlintStub, `${OXLINT_STUB_SRC}\n`, "utf8");
	writeFileSync(jscpdStub, `${JSCPD_STUB_SRC}\n`, "utf8");
	writeFileSync(
		join(manifestsDir, "native.json"),
		JSON.stringify({
			mappings: { "node-fetch": { replacements: ["fetch"] } },
			replacements: { fetch: { id: "fetch", type: "native" } },
		}),
		"utf8",
	);
	writeFileSync(
		join(manifestsDir, "micro-utilities.json"),
		JSON.stringify({
			mappings: { "is-odd": { replacements: ["is-odd-inline"] } },
			replacements: {
				"is-odd-inline": { id: "n % 2 !== 0", type: "simple", description: "Use modulo operator" },
			},
		}),
		"utf8",
	);
	return {
		HOME: emptyHome,
		USERPROFILE: emptyHome,
		DRONE_E18E_MANIFEST_DIR: manifestsDir,
		DRONE_MWG_BIN_SCRIPT: mwgStub,
		DRONE_OXLINT_BIN_SCRIPT: oxlintStub,
		DRONE_JSCPD_BIN_SCRIPT: jscpdStub,
	};
}

function git(cwd, args) {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();
}

function initRepoWithOriginMain() {
	const repoDir = makeTempDir("drone-guard-repo-");
	const stateDir = makeTempDir("drone-guard-state-");
	git(repoDir, ["init", "-b", "main"]);
	writeFileSync(join(repoDir, "README.md"), "# test\n", "utf8");
	writeFileSync(
		join(repoDir, "package.json"),
		`${JSON.stringify({ name: "tmp-pkg", version: "1.0.0", dependencies: {} }, null, 2)}\n`,
		"utf8",
	);
	git(repoDir, ["add", "."]);
	git(repoDir, ["commit", "-m", "init"]);
	const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
	git(repoDir, ["update-ref", "refs/remotes/origin/main", baseSha]);
	git(repoDir, ["checkout", "-b", "feat/test"]);
	return { repoDir, stateDir };
}

function runHook(hookScript, args, opts) {
	return spawnSync(process.execPath, [hookScript, ...args], {
		cwd: opts.cwd,
		encoding: "utf8",
		input: opts.stdin ? JSON.stringify(opts.stdin) : undefined,
		env: {
			...process.env,
			...createHermeticEnv(),
			DRONE_MWG_STATE_DIR: opts.stateDir,
			DRONE_MWG_SKIP_NETWORK: "1",
			DRONE_MWG_SKIP_REPO_CHECKS: "1",
			...opts.extraEnv,
		},
	});
}

function runStop(hookScript, repoDir, stateDir, extraEnv) {
	return runHook(hookScript, ["--engine", "agy", "--event", "Stop"], {
		cwd: repoDir,
		stateDir,
		stdin: { cwd: repoDir, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
		extraEnv,
	});
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("modern-web-guidance-hook hardening", () => {
	it("blocks Stop for committed UI files off origin/main until retrieve is recorded", () => {
		const { repoDir, stateDir } = initRepoWithOriginMain();
		const uiRel = "packages/desktop/src/renderer/src/SampleInput.tsx";
		const uiAbs = join(repoDir, uiRel);
		mkdirSync(dirname(uiAbs), { recursive: true });
		writeFileSync(uiAbs, "export const SampleInput = () => <button type='button'>OK</button>;\n", "utf8");
		git(repoDir, ["add", uiRel]);
		git(repoDir, ["commit", "-m", "add ui file without mwg"]);

		const blocked = runStop(MWG_HOOK, repoDir, stateDir);
		assert.equal(blocked.status, 0);
		const blockedJson = JSON.parse(blocked.stdout);
		assert.equal(blockedJson.decision, "continue");
		assert.match(blockedJson.reason ?? "", /SampleInput\.tsx/);

		const rec = runHook(MWG_HOOK, ["--record", "ime-safe-enter-submit", "--cwd", repoDir], {
			cwd: repoDir,
			stateDir,
		});
		assert.equal(rec.status, 0);

		writeFileSync(uiAbs, "export const SampleInput = () => <button type='button'>Done</button>;\n", "utf8");
		git(repoDir, ["add", uiRel]);
		git(repoDir, ["commit", "-m", "follow-up commit preserves receipt"]);

		const passed = runStop(MWG_HOOK, repoDir, stateDir);
		assert.equal(passed.status, 0);
		assert.deepEqual(JSON.parse(passed.stdout), { decision: "" });
	});

	it("catches legacy-scan bugs on Stop even after retrieve is recorded", () => {
		const { repoDir, stateDir } = initRepoWithOriginMain();
		const uiRel = "packages/desktop/src/renderer/src/SampleInput.tsx";
		const uiAbs = join(repoDir, uiRel);
		mkdirSync(dirname(uiAbs), { recursive: true });
		writeFileSync(
			uiAbs,
			'export const SampleInput = ({ send }: { send: () => void }) => <textarea onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} />;\n',
			"utf8",
		);
		const rec = runHook(MWG_HOOK, ["--record", "ime-safe-enter-submit", "--cwd", repoDir], {
			cwd: repoDir,
			stateDir,
		});
		assert.equal(rec.status, 0);

		const legacyBlocked = runStop(MWG_HOOK, repoDir, stateDir);
		assert.equal(legacyBlocked.status, 0);
		const legacyJson = JSON.parse(legacyBlocked.stdout);
		assert.equal(legacyJson.decision, "continue");
		assert.match(legacyJson.reason ?? "", /ime-safe-enter-submit/);
	});
});

describe("anti-reinvent-hook PreToolUse dep gate", () => {
	it("blocks adding e18e-replaceable packages to package.json and allows after --ack-dep", () => {
		const { repoDir, stateDir } = initRepoWithOriginMain();
		const pkgPath = join(repoDir, "package.json");
		const proposed = JSON.stringify(
			{ name: "tmp-pkg", version: "1.0.0", dependencies: { "is-odd": "^3.0.1", "node-fetch": "^3.3.0" } },
			null,
			2,
		);

		const denied = runHook(ANTI_HOOK, ["--engine", "agy", "--event", "PreToolUse"], {
			cwd: repoDir,
			stateDir,
			stdin: {
				cwd: repoDir,
				hookEventName: "PreToolUse",
				toolCall: { args: { Path: pkgPath, Content: proposed } },
			},
		});
		assert.equal(denied.status, 0);
		const deniedJson = JSON.parse(denied.stdout);
		assert.equal(deniedJson.decision, "deny");
		assert.match(deniedJson.reason ?? "", /is-odd/);
		assert.match(deniedJson.reason ?? "", /node-fetch/);

		runHook(ANTI_HOOK, ["--ack-dep", "is-odd:test-reason", "--cwd", repoDir], { cwd: repoDir, stateDir });
		runHook(ANTI_HOOK, ["--ack-dep", "node-fetch:test-reason", "--cwd", repoDir], { cwd: repoDir, stateDir });

		const allowed = runHook(ANTI_HOOK, ["--engine", "agy", "--event", "PreToolUse"], {
			cwd: repoDir,
			stateDir,
			stdin: {
				cwd: repoDir,
				hookEventName: "PreToolUse",
				toolCall: { args: { Path: pkgPath, Content: proposed } },
			},
		});
		assert.equal(allowed.status, 0);
		assert.deepEqual(JSON.parse(allowed.stdout), { decision: "allow" });
	});
});

describe("anti-reinvent-hook Stop oxlint and jscpd gates", () => {
	it("blocks when oxlint catches a reinvented built-in pattern", () => {
		const { repoDir, stateDir } = initRepoWithOriginMain();
		mkdirSync(join(repoDir, "src"), { recursive: true });
		writeFileSync(
			join(repoDir, "src/clock.ts"),
			"export const nowMs = (): number => new Date().getTime();\n",
			"utf8",
		);

		const res = runStop(ANTI_HOOK, repoDir, stateDir);
		assert.equal(res.status, 0);
		const parsed = JSON.parse(res.stdout);
		assert.equal(parsed.decision, "continue");
		assert.match(parsed.reason ?? "", /prefer-date-now/);
	});

	it("blocks when jscpd catches a duplicated 25-line function across 2 files and leaves no report files", () => {
		const { repoDir, stateDir } = initRepoWithOriginMain();
		mkdirSync(join(repoDir, "src"), { recursive: true });
		const body = Array.from(
			{ length: 24 },
			(_, i) => `  const v${i} = input.items.filter((x) => x.id > ${i}).map((x) => x.value * ${i + 1});`,
		).join("\n");
		const duplicated = `export function calc(input: { items: Array<{ id: number; value: number }> }) {\n${body}\n  return input.items.length;\n}\n`;
		writeFileSync(join(repoDir, "src/dup-a.ts"), duplicated, "utf8");
		writeFileSync(join(repoDir, "src/dup-b.ts"), duplicated, "utf8");

		const blocked = runStop(ANTI_HOOK, repoDir, stateDir);
		assert.equal(blocked.status, 0);
		const blockedJson = JSON.parse(blocked.stdout);
		assert.equal(blockedJson.decision, "continue");
		assert.match(blockedJson.reason ?? "", /jscpd/);

		const untracked = git(repoDir, ["ls-files", "--others", "--exclude-standard"])
			.split("\n")
			.filter(Boolean);
		assert.deepEqual(untracked.sort(), ["src/dup-a.ts", "src/dup-b.ts"]);

		runHook(ANTI_HOOK, ["--ack-clone", "intentional-test-dup", "--cwd", repoDir], { cwd: repoDir, stateDir });
		const allowed = runStop(ANTI_HOOK, repoDir, stateDir);
		assert.equal(allowed.status, 0);
		assert.deepEqual(JSON.parse(allowed.stdout), { decision: "" });
	});
});

describe("anti-reinvent-hook missing binaries", () => {
	it("degrades safely without blocking Stop when oxlint and jscpd binaries are missing", () => {
		const { repoDir, stateDir } = initRepoWithOriginMain();
		const emptyHome = makeTempDir("drone-guard-empty-home-");
		mkdirSync(join(repoDir, "src"), { recursive: true });
		writeFileSync(
			join(repoDir, "src/clean.ts"),
			`${Array.from({ length: 30 }, (_, i) => `export const v${i} = ${i};`).join("\n")}\n`,
			"utf8",
		);

		const res = runStop(ANTI_HOOK, repoDir, stateDir, {
			HOME: emptyHome,
			USERPROFILE: emptyHome,
			PATH: minimalGitPath(),
			DRONE_MWG_BIN_SCRIPT: "",
			DRONE_OXLINT_BIN_SCRIPT: "",
			DRONE_JSCPD_BIN_SCRIPT: "",
		});
		assert.equal(res.status, 0);
		assert.deepEqual(JSON.parse(res.stdout), { decision: "" });
		assert.match(res.stderr, /oxlint/);
		assert.match(res.stderr, /jscpd/);
	});
});
