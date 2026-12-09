import assert from "node:assert/strict";
import test from "node:test";
import { checkMacAppBootSmoke, evaluateBootSmokeOutput } from "./check-release-antigravity.mjs";

test("evaluateBootSmokeOutput passes when logs contain app ready and core ready without fatal errors", () => {
	const res = evaluateBootSmokeOutput({
		logText: '[INFO] [main] app ready {"source":"builtin"}\n[INFO] [main] core ready {"source":"builtin"}\n',
		stdout: "",
		stderr: "",
		exited: false,
	});
	assert.equal(res.status, "PASS");
});

test("evaluateBootSmokeOutput stays pending before core ready while process is still running", () => {
	const res = evaluateBootSmokeOutput({
		logText: '[INFO] [main] app ready {"source":"builtin"}\n',
		exited: false,
	});
	assert.equal(res.status, "PENDING");
});

test("evaluateBootSmokeOutput fails immediately on fatal bootstrap, missing module, or ACP registration error", () => {
	for (const snippet of [
		"[bootstrap] fatal startup error: Error: boom",
		"Error: Cannot find module 'typebox'",
		"[session-engine] failed to register antigravity-acp provider: Error: broken",
	]) {
		const resStderr = evaluateBootSmokeOutput({
			logText: `[INFO] [main] app ready\n[INFO] [main] core ready\n`,
			stderr: snippet,
			exited: false,
		});
		assert.equal(resStderr.status, "FAIL", `expected FAIL for stderr snippet: ${snippet}`);
		assert.match(resStderr.reason, /boot smoke detected/);

		const resLog = evaluateBootSmokeOutput({
			logText: `[INFO] [main] app ready\n${snippet}\n[INFO] [main] core ready\n`,
			stderr: "",
			exited: false,
		});
		assert.equal(resLog.status, "FAIL", `expected FAIL for log snippet: ${snippet}`);
		assert.match(resLog.reason, /boot smoke detected/);
	}
});

test("evaluateBootSmokeOutput fails when process exits before core ready", () => {
	const res = evaluateBootSmokeOutput({
		logText: "[INFO] [main] app ready\n",
		stderr: "unexpected crash",
		exited: true,
		exitCode: 1,
		exitSignal: null,
	});
	assert.equal(res.status, "FAIL");
	assert.match(res.reason, /exited before core ready/);
});

test("checkMacAppBootSmoke records NOT_RUN when target arch differs from host arch", async () => {
	const checks = [];
	const foreignArch = process.arch === "arm64" ? "x64" : "arm64";
	await checkMacAppBootSmoke("/nonexistent/Drone.app", "test:foreign", {
		addCheck: (id, status, detail) => checks.push({ id, status, detail }),
		arch: foreignArch,
	});
	assert.equal(checks.length, 1);
	assert.equal(checks[0].id, "mac-boot-smoke");
	assert.equal(checks[0].status, "NOT_RUN");
});
