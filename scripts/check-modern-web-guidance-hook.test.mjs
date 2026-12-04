import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
