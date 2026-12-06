import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK_SCRIPT = join(REPO_ROOT, ".claude/hooks/modern-web-guidance-hook.mjs");

function makeTempGitRepo(t) {
	const root = mkdtempSync(join(tmpdir(), "drone-mwg-hook-"));
	const stateDir = join(root, ".state");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
	writeFileSync(join(root, "README.md"), "# test\n", "utf8");
	execFileSync("git", ["add", "README.md"], { cwd: root });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
	return { root, stateDir };
}

function invokeHook({ engine, event, payload, stateDir, extraEnv = {} }) {
	return spawnSync(process.execPath, [HOOK_SCRIPT, "--engine", engine, "--event", event], {
		input: JSON.stringify(payload),
		encoding: "utf8",
		env: {
			...process.env,
			DRONE_MWG_STATE_DIR: stateDir,
			DRONE_MWG_SKIP_NETWORK: "1",
			DRONE_MWG_SKIP_STOP_VERIFY: "1",
			...extraEnv,
		},
	});
}

test("allows non-UI, test, and i18n edits without guidance receipt", (t) => {
	const { root, stateDir } = makeTempGitRepo(t);
	for (const rel of [
		"packages/backend/src/service.ts",
		"packages/desktop/src/renderer/src/v2/AppV2.test.tsx",
		"packages/desktop/src/renderer/src/i18n/zh.ts",
	]) {
		const res = invokeHook({
			engine: "agy",
			event: "PreToolUse",
			stateDir,
			payload: { cwd: root, toolCall: { name: "edit_file", args: { Path: join(root, rel) } } },
		});
		assert.equal(res.status, 0);
		assert.deepEqual(JSON.parse(res.stdout), { decision: "allow" });
	}
});

test("blocks unguided renderer UI edit until search + retrieve are recorded (Antigravity & Claude)", (t) => {
	const { root, stateDir } = makeTempGitRepo(t);
	const target = join(root, "packages/desktop/src/renderer/src/v2/AppV2.tsx");

	const deniedAgy = invokeHook({
		engine: "agy",
		event: "PreToolUse",
		stateDir,
		payload: { cwd: root, toolCall: { name: "edit_file", args: { Path: target } } },
	});
	assert.equal(deniedAgy.status, 0);
	assert.equal(JSON.parse(deniedAgy.stdout).decision, "deny");

	const deniedClaude = invokeHook({
		engine: "claude",
		event: "PreToolUse",
		stateDir,
		payload: { cwd: root, tool_input: { file_path: target } },
	});
	assert.equal(deniedClaude.status, 2);

	invokeHook({
		engine: "agy",
		event: "PostToolUse",
		stateDir,
		payload: {
			cwd: root,
			toolCall: {
				name: "run_command",
				args: { CommandLine: 'modern-web-guidance search "light dismiss dialog"' },
			},
		},
	});
	const searchOnly = invokeHook({
		engine: "agy",
		event: "PreToolUse",
		stateDir,
		payload: { cwd: root, toolCall: { name: "edit_file", args: { Path: target } } },
	});
	assert.equal(JSON.parse(searchOnly.stdout).decision, "deny");
	assert.match(JSON.parse(searchOnly.stdout).reason, /retrieve/);

	invokeHook({
		engine: "agy",
		event: "PostToolUse",
		stateDir,
		payload: {
			cwd: root,
			toolCall: { name: "run_command", args: { CommandLine: 'modern-web-guidance retrieve "dialog"' } },
		},
	});
	const allowedAgy = invokeHook({
		engine: "agy",
		event: "PreToolUse",
		stateDir,
		payload: { cwd: root, toolCall: { name: "edit_file", args: { Path: target } } },
	});
	assert.deepEqual(JSON.parse(allowedAgy.stdout), { decision: "allow" });

	const allowedClaude = invokeHook({
		engine: "claude",
		event: "PreToolUse",
		stateDir,
		payload: { cwd: root, tool_input: { file_path: target } },
	});
	assert.equal(allowedClaude.status, 0);
});

test("Stop hook catches shell-edited UI files without receipt, honors ack-trivial and loop guard", (t) => {
	const { root, stateDir } = makeTempGitRepo(t);
	const uiFile = join(root, "packages/desktop/src/renderer/src/v2/Pane.tsx");
	mkdirSync(dirname(uiFile), { recursive: true });
	writeFileSync(uiFile, "export const Pane = () => null;\n", "utf8");

	const blockedStop = invokeHook({
		engine: "agy",
		event: "Stop",
		stateDir,
		payload: { cwd: root, continuationActive: false },
	});
	assert.equal(JSON.parse(blockedStop.stdout).decision, "continue");

	const loopGuarded = invokeHook({
		engine: "agy",
		event: "Stop",
		stateDir,
		payload: { cwd: root, continuationActive: true },
	});
	assert.equal(JSON.parse(loopGuarded.stdout).decision, "");

	const ackRes = spawnSync(
		process.execPath,
		[HOOK_SCRIPT, "--ack-trivial", "pure copy update", "--cwd", root],
		{ env: { ...process.env, DRONE_MWG_STATE_DIR: stateDir }, encoding: "utf8" },
	);
	assert.equal(ackRes.status, 0);

	const passedStop = invokeHook({
		engine: "agy",
		event: "Stop",
		stateDir,
		payload: { cwd: root, continuationActive: false },
	});
	assert.equal(JSON.parse(passedStop.stdout).decision, "");
});

test("SessionStart runs update check and writes throttled update-state.json", (t) => {
	const { root, stateDir } = makeTempGitRepo(t);
	const startRes = invokeHook({
		engine: "agy",
		event: "SessionStart",
		stateDir,
		payload: { cwd: root },
	});
	assert.equal(startRes.status, 0);
	assert.deepEqual(JSON.parse(startRes.stdout), {});

	const statusRes = spawnSync(process.execPath, [HOOK_SCRIPT, "--status", "--cwd", root], {
		env: { ...process.env, DRONE_MWG_STATE_DIR: stateDir },
		encoding: "utf8",
	});
	assert.equal(statusRes.status, 0);
	const parsed = JSON.parse(statusRes.stdout);
	assert.equal(typeof parsed.update?.checkedAt, "number");
});

test("invoking hook through a symlink still runs and gates UI edits", (t) => {
	const { root, stateDir } = makeTempGitRepo(t);
	const linkDir = mkdtempSync(join(tmpdir(), "drone-mwg-link-"));
	t.after(() => rmSync(linkDir, { recursive: true, force: true }));
	const linkedHooksDir = join(linkDir, "hooks-link");
	symlinkSync(dirname(HOOK_SCRIPT), linkedHooksDir, "junction");
	const linkScript = join(linkedHooksDir, "modern-web-guidance-hook.mjs");

	const res = spawnSync(process.execPath, [linkScript, "--engine", "agy", "--event", "PreToolUse"], {
		input: JSON.stringify({
			cwd: root,
			toolCall: {
				name: "edit_file",
				args: { Path: join(root, "packages/desktop/src/renderer/src/v2/AppV2.tsx") },
			},
		}),
		encoding: "utf8",
		env: { ...process.env, DRONE_MWG_STATE_DIR: stateDir },
	});
	assert.equal(res.status, 0);
	assert.equal(JSON.parse(res.stdout).decision, "deny");
});

test("resolves relative paths against subdirectory cwd and unifies symlinked worktree receipts", (t) => {
	const { root, stateDir } = makeTempGitRepo(t);
	const desktopDir = join(root, "packages/desktop");
	mkdirSync(desktopDir, { recursive: true });
	const aliasDir = mkdtempSync(join(tmpdir(), "drone-mwg-alias-"));
	t.after(() => rmSync(aliasDir, { recursive: true, force: true }));
	const rootAlias = join(aliasDir, "repo-link");
	symlinkSync(realpathSync(root), rootAlias, "junction");

	const denied = invokeHook({
		engine: "agy",
		event: "PreToolUse",
		stateDir,
		payload: {
			cwd: desktopDir,
			toolCall: { name: "edit_file", args: { Path: "src/renderer/src/v2/AppV2.tsx" } },
		},
	});
	assert.equal(JSON.parse(denied.stdout).decision, "deny");

	invokeHook({
		engine: "agy",
		event: "PostToolUse",
		stateDir,
		payload: {
			cwd: rootAlias,
			toolCall: { name: "run_command", args: { CommandLine: 'modern-web-guidance retrieve "dialog"' } },
		},
	});
	const allowed = invokeHook({
		engine: "agy",
		event: "PreToolUse",
		stateDir,
		payload: {
			cwd: desktopDir,
			toolCall: { name: "edit_file", args: { Path: "src/renderer/src/v2/AppV2.tsx" } },
		},
	});
	assert.deepEqual(JSON.parse(allowed.stdout), { decision: "allow" });
});

test("rejects spoofed, flag-only, legacy-scan, and failed retrieve commands", (t) => {
	const { root, stateDir } = makeTempGitRepo(t);
	const target = join(root, "packages/desktop/src/renderer/src/v2/Dialog.tsx");
	for (const cmd of [
		'echo "modern-web-guidance retrieve dialog"',
		'rg "modern-web-guidance retrieve" .',
		"# modern-web-guidance retrieve dialog",
		"modern-web-guidance retrieve --help",
		"modern-web-guidance retrieve",
		"modern-web-guidance retrieve > /tmp/out.md",
		"modern-web-guidance legacy-scan packages/desktop/src/renderer",
	]) {
		invokeHook({
			engine: "agy",
			event: "PostToolUse",
			stateDir,
			payload: { cwd: root, toolCall: { name: "run_command", args: { CommandLine: cmd } } },
		});
	}
	invokeHook({
		engine: "claude",
		event: "PostToolUse",
		stateDir,
		payload: {
			cwd: root,
			tool_input: { command: 'modern-web-guidance retrieve "dialog"' },
			tool_response: { is_error: true, exit_code: 1 },
		},
	});
	const denied = invokeHook({
		engine: "agy",
		event: "PreToolUse",
		stateDir,
		payload: { cwd: root, toolCall: { name: "replace_file_content", args: { TargetFile: target } } },
	});
	assert.equal(JSON.parse(denied.stdout).decision, "deny");
});

test("accepts flag-before-subcommand retrieve and Antigravity view_file guide reads", (t) => {
	const { root, stateDir } = makeTempGitRepo(t);
	const target = join(root, "packages/desktop/src/renderer/src/v2/Dialog.tsx");
	invokeHook({
		engine: "claude",
		event: "PostToolUse",
		stateDir,
		payload: {
			cwd: root,
			tool_input: {
				command: 'npx -y modern-web-guidance@latest --skill-version 2026_11_26 retrieve "dialog"',
			},
			tool_response: { is_error: false, exit_code: 0 },
		},
	});
	const allowedCli = invokeHook({
		engine: "agy",
		event: "PreToolUse",
		stateDir,
		payload: { cwd: root, toolCall: { name: "replace_file_content", args: { TargetFile: target } } },
	});
	assert.deepEqual(JSON.parse(allowedCli.stdout), { decision: "allow" });

	const { root: root2, stateDir: stateDir2 } = makeTempGitRepo(t);
	invokeHook({
		engine: "agy",
		event: "PostToolUse",
		stateDir: stateDir2,
		payload: {
			cwd: root2,
			toolCall: {
				name: "view_file",
				args: { AbsolutePath: "/tmp/modern-web-guidance/guides/html/dialog.md" },
			},
		},
	});
	const allowedView = invokeHook({
		engine: "agy",
		event: "PreToolUse",
		stateDir: stateDir2,
		payload: {
			cwd: root2,
			toolCall: {
				name: "edit_file",
				args: { Path: join(root2, "packages/desktop/src/renderer/src/v2/Dialog.tsx") },
			},
		},
	});
	assert.deepEqual(JSON.parse(allowedView.stdout), { decision: "allow" });
});

test("Stop honors non-normal Antigravity termination reasons and Claude stop_hook_active", (t) => {
	const { root, stateDir } = makeTempGitRepo(t);
	const uiFile = join(root, "packages/desktop/src/renderer/src/v2/Pane.tsx");
	mkdirSync(dirname(uiFile), { recursive: true });
	writeFileSync(uiFile, "export const Pane = () => null;\n", "utf8");

	for (const payload of [
		{ cwd: root, terminationReason: "USER_CANCELED" },
		{ cwd: root, terminationReason: "ERROR", error: "boom" },
	]) {
		const res = invokeHook({ engine: "agy", event: "Stop", stateDir, payload });
		assert.equal(JSON.parse(res.stdout).decision, "");
	}
	const normalStop = invokeHook({
		engine: "agy",
		event: "Stop",
		stateDir,
		payload: { cwd: root, terminationReason: "NO_TOOL_CALL", continuationActive: false },
	});
	assert.equal(JSON.parse(normalStop.stdout).decision, "continue");

	const claudeGuarded = invokeHook({
		engine: "claude",
		event: "Stop",
		stateDir,
		payload: { cwd: root, stop_hook_active: true },
	});
	assert.equal(claudeGuarded.status, 0);
});

test("SessionStart throttles recent offline check; hook tolerates malformed stdin and empty CLI flags", (t) => {
	const { root, stateDir } = makeTempGitRepo(t);
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(
		join(stateDir, "update-state.json"),
		JSON.stringify({ checkedAt: Date.now(), version: null, offline: true }),
		"utf8",
	);
	const autoRes = spawnSync(process.execPath, [HOOK_SCRIPT, "--auto-update", "--cwd", root], {
		env: { ...process.env, DRONE_MWG_STATE_DIR: stateDir },
		encoding: "utf8",
	});
	assert.equal(autoRes.status, 0);
	assert.equal(JSON.parse(autoRes.stdout).throttled, true);

	const badJson = spawnSync(process.execPath, [HOOK_SCRIPT, "--engine", "agy", "--event", "PreToolUse"], {
		input: "{not-valid-json",
		encoding: "utf8",
		env: { ...process.env, DRONE_MWG_STATE_DIR: stateDir },
	});
	assert.equal(badJson.status, 0);
	assert.deepEqual(JSON.parse(badJson.stdout), { decision: "allow" });

	const bareAck = spawnSync(process.execPath, [HOOK_SCRIPT, "--cwd", root, "--ack-trivial"], {
		env: { ...process.env, DRONE_MWG_STATE_DIR: stateDir },
		encoding: "utf8",
	});
	assert.equal(bareAck.status, 0);
	assert.equal(JSON.parse(bareAck.stdout).trivialAck, "trivial-ui-edit");
});
