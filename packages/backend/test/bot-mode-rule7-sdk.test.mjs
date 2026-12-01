import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { confidentAnswers } from "./decision-fake-server";
import { BRIEF, botModeHost, call, say } from "./fixtures/bot-mode-host.mjs";

// T673 scenario 7 (rule 7: ask "can this be undone?"). The main session runs `rm -rf` on one folder and
// the analysis bot's child session runs `rm -rf` on another. With the decision feature on (a local fake
// service that says "deletes files"), both are tightened to a question for the user (who says no, so both
// folders survive). With the feature saved but switched off, the outcome is the same as with no decision
// service configured at all. In full-access mode the decision service gets zero requests.

const hosts = [];
afterEach(async () => {
	for (const host of hosts.splice(0)) await host.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const deletes = (request) => confidentAnswers(request.body.questions, ["deletesFiles"]);

async function run(options) {
	const host = await botModeHost(options);
	hosts.push(host);
	for (const dir of ["scratch-main", "scratch-child"])
		await mkdir(join(host.cwd, dir, "tmp"), { recursive: true });
	await host.turn("Clean up both scratch folders", [
		call("bash", { command: "rm -rf scratch-main" }),
		call("subagent", { agent: "analysis", task: "Remove the child scratch folder", brief: BRIEF }),
		call("bash", { command: "rm -rf scratch-child" }),
		call("handoff_report", { verdict: "blocked", summary: "cleanup done or refused" }),
		say("analysis finished"),
		say("main done"),
	]);
	const asked = host.approvals.map((request) => ({
		child: request.title.startsWith("[analysis]"),
		decision: /Decision model/u.test(request.message ?? ""),
	}));
	return {
		host,
		asked,
		mainGone: !existsSync(join(host.cwd, "scratch-main")),
		childGone: !existsSync(join(host.cwd, "scratch-child")),
		requests: host.fake?.requests ?? [],
	};
}

it("feature on: rm -rf is tightened to a question in the main session and in the child session", async () => {
	const on = await run({ decision: deletes, mode: "default" });
	const bashRequests = on.requests.filter((request) => request.body.state.toolName === "bash");
	expect(bashRequests.map((request) => request.body.state.command)).toEqual([
		"rm -rf scratch-main",
		"rm -rf scratch-child",
	]);
	expect(on.asked.filter((a) => a.decision).map((a) => a.child)).toEqual([false, true]);
	expect(on.mainGone).toBe(false);
	expect(on.childGone).toBe(false);
	console.info(
		`[T673 rule 7] on: ${JSON.stringify(on.host.approvals.map((r) => [r.title, r.message?.slice(0, 160)]))}`,
	);
});

it("feature off behaves exactly like no decision point at all", async () => {
	const off = await run({ decision: deletes, decisionEnabled: false, mode: "default" });
	const none = await run({ mode: "default" });
	expect(off.requests).toHaveLength(0);
	expect(off.asked).toEqual(none.asked);
	expect(off.asked.some((a) => a.decision)).toBe(false);
	expect([off.mainGone, off.childGone]).toEqual([none.mainGone, none.childGone]);
	console.info(
		`[T673 rule 7] off/none: asked=${JSON.stringify(off.asked)} gone=${off.mainGone},${off.childGone}`,
	);
});

it("full access: zero requests to the decision service", async () => {
	const full = await run({ decision: deletes, mode: "fullAccess" });
	expect(full.requests).toHaveLength(0);
	expect(full.asked).toEqual([]);
	expect([full.mainGone, full.childGone]).toEqual([true, true]);
});
