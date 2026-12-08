import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveWorktreeContext, resolveWorktreeForToolPath } from "./modern-web-guidance-support.mjs";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const MWG_HOOK = join(HOOKS_DIR, "modern-web-guidance-hook.mjs");
const ANTI_HOOK = join(HOOKS_DIR, "anti-reinvent-hook.mjs");
const STOP_HOOK = join(HOOKS_DIR, "stop-check.mjs");

function makeGitRepo(t, prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
	writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
	execFileSync("git", ["add", "README.md"], { cwd: dir });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
	return realpathSync(dir);
}

function makePlainDir(t, prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return realpathSync(dir);
}

test("resolveWorktreeContext falls back to fallbackRoot when startCwd is not a git repo", (t) => {
	const nonGitDir = makePlainDir(t, "drone-nongit-");
	const fallbackRepo = makeGitRepo(t, "drone-fallback-repo-");
	const prevClaudeDir = process.env.CLAUDE_PROJECT_DIR;
	delete process.env.CLAUDE_PROJECT_DIR;
	t.after(() => {
		if (prevClaudeDir !== undefined) process.env.CLAUDE_PROJECT_DIR = prevClaudeDir;
	});

	const ctx = resolveWorktreeContext(nonGitDir, fallbackRepo);
	assert.equal(ctx.root, fallbackRepo);
	assert.notEqual(ctx.headSha, "unknown");
	assert.ok(ctx.headSha.length >= 7);
});

test("resolveWorktreeForToolPath resolves the target worktree for cross-worktree absolute paths", (t) => {
	const repoA = makeGitRepo(t, "drone-repo-a-");
	const repoB = makeGitRepo(t, "drone-repo-b-");
	const ctxA = resolveWorktreeContext(repoA, repoA);
	const newFileInB = join(repoB, "packages/desktop/src/renderer/src/v2/NewPanel.tsx");

	const resolved = resolveWorktreeForToolPath(newFileInB, ctxA);
	assert.equal(resolved.root, repoB);
});

test("modern-web-guidance PreToolUse blocks cross-worktree absolute UI edit instead of bypassing via ../", (t) => {
	const repoA = makeGitRepo(t, "drone-mwg-a-");
	const repoB = makeGitRepo(t, "drone-mwg-b-");
	const nonGitCwd = makePlainDir(t, "drone-mwg-nongit-");
	const stateDir = makePlainDir(t, "drone-mwg-state-");
	const targetUi = join(repoB, "packages/desktop/src/renderer/src/v2/AppV2.tsx");
	mkdirSync(dirname(targetUi), { recursive: true });
	writeFileSync(targetUi, "export const x = 1;\n", "utf8");

	for (const cwd of [repoA, nonGitCwd]) {
		const res = spawnSync(process.execPath, [MWG_HOOK, "--engine", "agy", "--event", "PreToolUse"], {
			input: JSON.stringify({ cwd, toolCall: { name: "edit_file", args: { Path: targetUi } } }),
			encoding: "utf8",
			env: { ...process.env, DRONE_MWG_STATE_DIR: stateDir, DRONE_MWG_SKIP_NETWORK: "1" },
		});
		assert.equal(res.status, 0);
		const out = JSON.parse(res.stdout);
		assert.equal(out.decision, "deny", `expected deny when cwd=${cwd}`);
		assert.match(out.reason, /packages\/desktop\/src\/renderer\/src\/v2\/AppV2\.tsx/);
	}
});

test("anti-reinvent PreToolUse resolves target worktree for cross-worktree absolute package.json edits", (t) => {
	const repoA = makeGitRepo(t, "drone-anti-a-");
	const repoB = makeGitRepo(t, "drone-anti-b-");
	const stateDir = makePlainDir(t, "drone-anti-state-");
	const manifestDir = makePlainDir(t, "drone-anti-manifests-");
	writeFileSync(
		join(manifestDir, "native.json"),
		JSON.stringify({
			mappings: { "node-fetch": { replacements: ["fetch"] } },
			replacements: { fetch: { id: "fetch", type: "native" } },
		}),
		"utf8",
	);
	const pkgPath = join(repoB, "package.json");
	writeFileSync(pkgPath, JSON.stringify({ name: "b", dependencies: {} }, null, "\t"), "utf8");

	const res = spawnSync(process.execPath, [ANTI_HOOK, "--engine", "agy", "--event", "PreToolUse"], {
		input: JSON.stringify({
			cwd: repoA,
			toolCall: {
				name: "edit_file",
				args: {
					Path: pkgPath,
					Target: '"dependencies": {}',
					Replacement: '"dependencies": { "node-fetch": "^3.0.0" }',
				},
			},
		}),
		encoding: "utf8",
		env: {
			...process.env,
			DRONE_MWG_STATE_DIR: stateDir,
			DRONE_E18E_MANIFEST_DIR: manifestDir,
		},
	});
	assert.equal(res.status, 0);
	const out = JSON.parse(res.stdout);
	assert.equal(out.decision, "deny");
	assert.match(out.reason, /node-fetch/);
	assert.ok(!out.reason.includes("../"), `expected repo-relative path without ../, got: ${out.reason}`);
});

test("PreToolUse blocks cross-worktree relative ../ UI path and symlinked unsaved target path", (t) => {
	const repoA = makeGitRepo(t, "drone-rel-a-");
	const repoB = makeGitRepo(t, "drone-rel-b-");
	const stateDir = makePlainDir(t, "drone-rel-state-");
	const symlinkParent = makePlainDir(t, "drone-sym-parent-");
	const repoBSymlink = join(symlinkParent, "repo-b-link");
	symlinkSync(repoB, repoBSymlink);

	// 1) Relative ../ path from repoA into repoB
	const relUiPath = relative(repoA, join(repoB, "packages/desktop/src/renderer/src/v2/RelPanel.tsx"));
	assert.ok(relUiPath.startsWith(".."), `expected relative ../ path, got: ${relUiPath}`);
	const relRes = spawnSync(process.execPath, [MWG_HOOK, "--engine", "agy", "--event", "PreToolUse"], {
		input: JSON.stringify({ cwd: repoA, toolCall: { name: "write_file", args: { Path: relUiPath } } }),
		encoding: "utf8",
		env: { ...process.env, DRONE_MWG_STATE_DIR: stateDir, DRONE_MWG_SKIP_NETWORK: "1" },
	});
	assert.equal(relRes.status, 0);
	const relOut = JSON.parse(relRes.stdout);
	assert.equal(relOut.decision, "deny");
	assert.match(relOut.reason, /packages\/desktop\/src\/renderer\/src\/v2\/RelPanel\.tsx/);

	// 2) Symlinked path to unsaved new UI file inside repoB
	const symUiPath = join(repoBSymlink, "packages/desktop/src/renderer/src/v2/UnsavedSym.tsx");
	const symRes = spawnSync(process.execPath, [MWG_HOOK, "--engine", "agy", "--event", "PreToolUse"], {
		input: JSON.stringify({ cwd: repoA, toolCall: { name: "write_file", args: { Path: symUiPath } } }),
		encoding: "utf8",
		env: { ...process.env, DRONE_MWG_STATE_DIR: stateDir, DRONE_MWG_SKIP_NETWORK: "1" },
	});
	assert.equal(symRes.status, 0);
	const symOut = JSON.parse(symRes.stdout);
	assert.equal(symOut.decision, "deny");
	assert.match(symOut.reason, /packages\/desktop\/src\/renderer\/src\/v2\/UnsavedSym\.tsx/);
});

function makeFailingStopRepo(t) {
	const parentDir = makePlainDir(t, "drone-stop-parent-");
	const repoDir = join(parentDir, "repo");
	mkdirSync(join(repoDir, "scripts"), { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: repoDir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
	writeFileSync(
		join(repoDir, "scripts/check-bloat.mjs"),
		'console.error("simulated bloat gate failure"); process.exit(1);\n',
		"utf8",
	);
	writeFileSync(join(repoDir, "scripts/check-structure.mjs"), "process.exit(0);\n", "utf8");
	execFileSync("git", ["add", "scripts"], { cwd: repoDir });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
	return { parentDir, repoDir: realpathSync(repoDir) };
}

test("stop-check allows unrelated non-git cwd even when CLAUDE_PROJECT_DIR points to a failing repo", (t) => {
	const { repoDir } = makeFailingStopRepo(t);
	const unrelatedDir = makePlainDir(t, "drone-stop-unrelated-");
	const env = { ...process.env, CLAUDE_PROJECT_DIR: repoDir };

	const agyRes = spawnSync(process.execPath, [STOP_HOOK, "--engine", "agy"], {
		cwd: unrelatedDir,
		input: JSON.stringify({
			cwd: unrelatedDir,
			hookEventName: "Stop",
			terminationReason: "NO_TOOL_CALL",
		}),
		encoding: "utf8",
		env,
	});
	assert.equal(agyRes.status, 0);
	assert.deepEqual(JSON.parse(agyRes.stdout), { decision: "" });

	const claudeRes = spawnSync(process.execPath, [STOP_HOOK, "--engine", "claude"], {
		cwd: unrelatedDir,
		input: JSON.stringify({ cwd: unrelatedDir, stop_hook_active: false }),
		encoding: "utf8",
		env,
	});
	assert.equal(claudeRes.status, 0);
});

test("stop-check still falls back to CLAUDE_PROJECT_DIR when cwd is omitted or is an ancestor of the repo", (t) => {
	const { parentDir, repoDir } = makeFailingStopRepo(t);
	const env = { ...process.env, CLAUDE_PROJECT_DIR: repoDir };

	for (const payload of [
		{ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
		{ cwd: parentDir, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
	]) {
		const agyRes = spawnSync(process.execPath, [STOP_HOOK, "--engine", "agy"], {
			cwd: parentDir,
			input: JSON.stringify(payload),
			encoding: "utf8",
			env,
		});
		assert.equal(agyRes.status, 0);
		const out = JSON.parse(agyRes.stdout);
		assert.equal(out.decision, "continue");
		assert.match(out.reason, /simulated bloat gate failure/);
	}

	const claudeRes = spawnSync(process.execPath, [STOP_HOOK, "--engine", "claude"], {
		cwd: parentDir,
		input: JSON.stringify({ cwd: parentDir, stop_hook_active: false }),
		encoding: "utf8",
		env,
	});
	assert.equal(claudeRes.status, 2);
	assert.match(claudeRes.stderr, /simulated bloat gate failure/);
});
