import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveWorktreeContext, resolveWorktreeForToolPath } from "./modern-web-guidance-support.mjs";

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const MWG_HOOK = join(HOOKS_DIR, "modern-web-guidance-hook.mjs");
const ANTI_HOOK = join(HOOKS_DIR, "anti-reinvent-hook.mjs");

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
