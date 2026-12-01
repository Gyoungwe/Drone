import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { confidentAnswers } from "./decision-fake-server";
import { BRIEF, botModeHost, call, say } from "./fixtures/bot-mode-host.mjs";

// T673 scenario 7 (rule 7: ask "can this be undone?"). The main session runs `rm -rf` on one folder and
// the analysis bot's child session runs `rm -rf` on another. Since T674 the fixed irreversible list asks
// for both in default mode before any decision review (the user says no, so both folders survive) — with
// the decision feature on, saved but switched off, or not configured at all. In full-access mode nothing
// is asked and the decision service gets zero requests.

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
		plain: (request.message ?? "").startsWith("这条命令会删除整个目录，删除后无法恢复。"),
	}));
	return {
		host,
		asked,
		mainGone: !existsSync(join(host.cwd, "scratch-main")),
		childGone: !existsSync(join(host.cwd, "scratch-child")),
		requests: host.fake?.requests ?? [],
	};
}

const ASKED_BOTH = [
	{ child: false, decision: false, plain: true },
	{ child: true, decision: false, plain: true },
];

it("feature on: the fixed list asks for rm -rf in the main and the child session before any review", async () => {
	const on = await run({ decision: deletes, mode: "default" });
	const bashRequests = on.requests.filter((request) => request.body.state.toolName === "bash");
	expect(bashRequests).toEqual([]);
	expect(on.asked).toEqual(ASKED_BOTH);
	expect(on.mainGone).toBe(false);
	expect(on.childGone).toBe(false);
	console.info(
		`[T673 rule 7] on: ${JSON.stringify(on.host.approvals.map((r) => [r.title, r.message?.slice(0, 160)]))}`,
	);
});

it("feature off behaves exactly like no decision point at all: both ask", async () => {
	const off = await run({ decision: deletes, decisionEnabled: false, mode: "default" });
	const none = await run({ mode: "default" });
	expect(off.requests).toHaveLength(0);
	expect(off.asked).toEqual(ASKED_BOTH);
	expect(none.asked).toEqual(ASKED_BOTH);
	expect([off.mainGone, off.childGone]).toEqual([false, false]);
	expect([none.mainGone, none.childGone]).toEqual([false, false]);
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

it("always allow on a fixed-list question runs that command but is not remembered for the project", async () => {
	const always = await run({ answer: () => "allowAlways", mode: "default" });
	expect(always.asked.map((a) => a.plain)).toEqual([true, true]);
	expect([always.mainGone, always.childGone]).toEqual([true, true]);
	const workspaces = join(always.host.agentDir, "workspaces.json");
	const remembered = existsSync(workspaces) ? await readFile(workspaces, "utf8") : "";
	expect(remembered).not.toContain("rm -rf");
});
