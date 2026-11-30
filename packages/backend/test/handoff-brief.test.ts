import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BotDraft } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { BotRuntime } from "../src/bots/runtime";
import {
	BRIEF_INCOMPLETE,
	firstChildMessage,
	isNumberedBot,
	launchTasks,
	requireBrief,
} from "../src/handoffs/brief";
import { BotService } from "../src/services/bots";
import type { SubagentDefinition } from "../src/tools/subagent/agents";

// T660 acceptance 1: numbered bots need all five brief fields; scout and legacy definitions do not,
// and their first message is the task text byte for byte.

const meta = (id: string) => ({
	id,
	state: "ready" as const,
	issues: [],
	approval: "builtin" as const,
	confirmedBefore: false,
	main: false,
	overridesBuiltin: false,
});
const agent = (id?: string, idDerived = false): SubagentDefinition => ({
	name: id ?? "plain",
	description: "",
	tools: ["read"],
	systemPrompt: "",
	source: "user",
	...(id ? { bot: { ...meta(id), ...(idDerived ? { idDerived: true as const } : {}) } } : {}),
});
const BRIEF = {
	goal: "Which genes change?",
	scope: "Registered counts v3 only",
	acceptance: "Table with direction declared",
	verification: "Readiness check passes",
	deliverables: "Result path and manifest path",
};

describe("isNumberedBot", () => {
	it("counts definitions that carry an id from their file", () => {
		expect(isNumberedBot(agent("literature"))).toBe(true);
		expect(isNumberedBot(agent("bot-0123456789abcdef"))).toBe(true);
		expect(isNumberedBot(agent("legacy-0123456789abcdef"))).toBe(true);
		expect(isNumberedBot(agent("scout"))).toBe(false);
		expect(isNumberedBot(agent("legacy-0123456789abcdef", true))).toBe(false);
		expect(isNumberedBot(agent())).toBe(false);
	});

	it("follows the roster: a legacy file is numbered once the Bots page writes its id back", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-handoff-numbered-"));
		try {
			const agentDir = join(root, "agent");
			await mkdir(join(agentDir, "agents"), { recursive: true });
			const runtime = new BotRuntime({ agentDir: () => agentDir });
			const models = {
				getSubagentModel: async () => undefined,
				setSubagentModel: async () => ({ hiddenModels: {}, subagentModels: {}, subagentThinking: {} }),
				getSubagentThinking: async () => undefined,
				setSubagentThinking: async () => ({ hiddenModels: {}, subagentModels: {}, subagentThinking: {} }),
			};
			const service = new BotService(runtime, models);
			const file = join(agentDir, "agents", "old.md");
			await writeFile(file, "---\nname: old\n---\nOld prompt\n");
			const find = async () =>
				(await runtime.catalog(undefined, false)).find((entry) => entry.name === "old");
			const before = await find();
			expect(before?.bot).toMatchObject({ id: expect.stringMatching(/^legacy-/), idDerived: true });
			expect(isNumberedBot(before ?? agent())).toBe(false);
			const draft: BotDraft = {
				id: before?.bot.id,
				name: "old",
				description: "",
				prompt: "p",
				tools: ["read"],
			};
			const saved = await service.save({ ...draft, memory: "global" });
			expect(saved).toMatchObject({ id: before?.bot.id, memory: "global" });
			expect(await readFile(file, "utf8")).toContain(`id: "${before?.bot.id}"`);
			const after = await find();
			expect(after?.bot).toMatchObject({ id: before?.bot.id, memory: "global" });
			expect(after?.bot.idDerived).toBeUndefined();
			expect(isNumberedBot(after ?? agent())).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("requireBrief", () => {
	it("refuses a numbered bot without a brief and names every missing field in order", () => {
		expect(() => requireBrief(agent("analysis"), undefined)).toThrow(
			`${BRIEF_INCOMPLETE}: "analysis" is a numbered bot and needs a task brief; missing or blank: goal, scope, acceptance, verification, deliverables.`,
		);
	});

	it.each(["goal", "scope", "acceptance", "verification", "deliverables"] as const)(
		"refuses when %s is missing or blank",
		(field) => {
			const missing = { ...BRIEF, [field]: undefined };
			const blank = { ...BRIEF, [field]: "  \n " };
			for (const brief of [missing, blank])
				expect(() => requireBrief(agent("analysis"), brief)).toThrow(
					new RegExp(`^${BRIEF_INCOMPLETE}: .*missing or blank: ${field}\\.$`),
				);
		},
	);

	it("returns the trimmed brief for a bot and nothing for scout or legacy definitions", () => {
		expect(requireBrief(agent("analysis"), { ...BRIEF, goal: "  Which genes change?\n" })).toEqual(BRIEF);
		expect(requireBrief(agent("scout"), undefined)).toBeUndefined();
		expect(requireBrief(agent("legacy-0123456789abcdef", true), BRIEF)).toBeUndefined();
		expect(requireBrief(agent(), undefined)).toBeUndefined();
	});
});

describe("firstChildMessage", () => {
	it("is the task text itself when there is no brief", () => {
		const task = "/look at src\n  keep spacing  ";
		expect(firstChildMessage({ task })).toBe(task);
	});

	it("renders the five fields in a fixed order and the hand-back rule", () => {
		const message = firstChildMessage({ task: "Run DE", brief: BRIEF });
		const order = [
			"# Task brief",
			"## Request",
			"Run DE",
			"## Goal — what to answer",
			BRIEF.goal,
			"## Scope — what to use",
			BRIEF.scope,
			"## Acceptance — what counts as done",
			BRIEF.acceptance,
			"## Verification — how it will be checked",
			BRIEF.verification,
			"## Deliverables — what to hand back",
			BRIEF.deliverables,
			"## Hand back",
		];
		const positions = order.map((part) => message.indexOf(part));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect([...positions].sort((a, b) => a - b)).toEqual(positions);
		expect(message).toContain("`handoff_report`");
		expect(message).toContain("exactly one of pass, issue or blocked");
		expect(message).toContain("at least one evidence item");
	});
});

describe("launchTasks", () => {
	it("keeps each task's brief through normalization", () => {
		expect(
			launchTasks({
				agent: "analysis",
				task: "one",
				brief: BRIEF,
				tasks: [{ agent: "scout", task: "two" }],
			}),
		).toEqual([
			{ agent: "analysis", task: "one", brief: BRIEF },
			{ agent: "scout", task: "two" },
		]);
	});

	it("keeps the old error text for a missing task", () => {
		expect(() => launchTasks({ agent: "scout" })).toThrow('Missing "agent"/"task"');
	});
});
