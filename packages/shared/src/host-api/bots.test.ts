import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { BotsContract } from "./bots";
import { channelOf } from "./define";

const summary = {
	id: "literature",
	name: "literature",
	description: "Finds papers",
	source: "builtin",
	avatar: "dragonfly",
	approval: "builtin",
	confirmedBefore: false,
	state: "ready",
	issues: [],
	model: "anthropic/x",
	tools: ["read"],
	enabled: true,
	memoryAccess: { global: "readwrite", project: "readwrite" },
	permission: "ask",
	memory: "global",
	schedule: [
		{ name: "Scan", task: "New preprints", frequency: "daily", time: "08:30", enabled: true },
		{ name: "Digest", task: "Weekly", frequency: "weekly", weekdays: ["mon"], time: "17:00", enabled: false },
		{ name: "Watch", task: "Queue", frequency: "hourly", everyHours: 6, time: "00:00", enabled: true },
	],
	playbooks: ["quick-check"],
	working: false,
	main: false,
	overridesBuiltin: false,
};
const digest = "a".repeat(64);
const run = {
	runId: "r1",
	botId: "literature",
	botName: "literature",
	source: "builtin",
	parentSessionId: "p1",
	childSessionId: "c1",
	projectDir: null,
	startedAt: 1,
	endedAt: 2,
	status: "done",
	sessionFile: "/s/c1.jsonl",
};

describe("BotsContract", () => {
	it("names one channel per method", () => {
		expect(Object.keys(BotsContract.methods).map((method) => channelOf(BotsContract, method))).toEqual([
			"bots:list",
			"bots:get",
			"bots:save",
			"bots:copyBuiltin",
			"bots:remove",
			"bots:approve",
			"bots:runs",
			"bots:createFromProposal",
			"bots:updateCapabilities",
			"bots:resetCapabilities",
		]);
	});

	it("validates list and get", () => {
		const m = BotsContract.methods;
		expect(Check(m.list.args, [{}])).toBe(true);
		expect(Check(m.list.args, [{ cwd: "/p" }])).toBe(true);
		expect(Check(m.list.result, [summary])).toBe(true);
		expect(Check(m.list.result, [{ ...summary, state: "broken" }])).toBe(false);
		expect(Check(m.list.result, [{ ...summary, state: "draft", issues: [{ code: "draft" }] }])).toBe(true);
		expect(Check(m.list.result, [{ ...summary, issues: [{ code: "bundled-unverified" }] }])).toBe(true);
		expect(Check(m.list.result, [{ ...summary, unknown: 1 }])).toBe(false);
		expect(Check(m.list.result, [{ ...summary, issues: [{ code: "needs-approval" }] }])).toBe(true);
		expect(Check(m.list.result, [{ ...summary, issues: [{ code: "made-up" }] }])).toBe(false);
		expect(Check(m.get.args, [{ id: "literature", cwd: "/p" }])).toBe(true);
		expect(Check(m.get.result, null)).toBe(true);
		expect(Check(m.get.result, { ...summary, prompt: "Find papers." })).toBe(true);
		expect(Check(m.get.result, summary)).toBe(false);
	});

	it("validates save, copyBuiltin, remove and approve", () => {
		const m = BotsContract.methods;
		const draft = { name: "helper", description: "", prompt: "Help.", tools: ["read"] };
		expect(Check(m.save.args, [draft])).toBe(true);
		expect(
			Check(m.save.args, [{ ...draft, id: "bot-1", memory: "project", schedule: summary.schedule }]),
		).toBe(true);
		expect(Check(m.save.args, [{ ...draft, name: "" }])).toBe(false);
		expect(Check(m.save.args, [{ ...draft, schedule: [{ ...summary.schedule[0], time: "9am" }] }])).toBe(
			false,
		);
		expect(Check(m.save.args, [{ ...draft, schedule: [{ ...summary.schedule[2], everyHours: 5 }] }])).toBe(
			false,
		);
		expect(Check(m.save.args, [{ ...draft, source: "builtin" }])).toBe(false);
		expect(Check(m.save.result, { ...summary, prompt: "x" })).toBe(true);
		expect(Check(m.copyBuiltin.args, ["literature"])).toBe(true);
		expect(Check(m.copyBuiltin.args, [""])).toBe(false);
		expect(Check(m.remove.args, ["bot-1"])).toBe(true);
		expect(Check(m.remove.result, true)).toBe(true);
		expect(Check(m.approve.args, [{ id: "bot-1", digest }])).toBe(true);
		expect(Check(m.approve.args, [{ id: "bot-1", digest: "short" }])).toBe(false);
		expect(Check(m.approve.result, { ...summary, approval: "approved", digest })).toBe(true);
	});

	it("validates run index pages", () => {
		const m = BotsContract.methods;
		expect(Check(m.runs.args, [{ botId: "literature", offset: 0, limit: 20 }])).toBe(true);
		expect(Check(m.runs.args, [{ botId: "literature", limit: 500 }])).toBe(false);
		expect(Check(m.runs.result, { runs: [run], total: 1, offset: 0 })).toBe(true);
		expect(Check(m.runs.result, { runs: [{ ...run, status: "interrupted" }], total: 1, offset: 0 })).toBe(
			true,
		);
		expect(Check(m.runs.result, { runs: [{ ...run, status: "lost" }], total: 1, offset: 0 })).toBe(false);
	});
});
