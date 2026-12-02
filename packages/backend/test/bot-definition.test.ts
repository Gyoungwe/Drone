import { expect, it } from "vitest";
import { parseBotFile } from "../src/bots/definition";
import { parseAgentMarkdown } from "../src/tools/subagent/agents";

const file = (header: string, body = "Do the job.") => `---\n${header}\n---\n\n${body}`;

it("reads the old line-by-line format with the same results as before", () => {
	// Not valid YAML (a second colon in a plain scalar): falls back to the old reader.
	const legacy = file("name: lit\ndescription: Papers: fast\ntools: read, grep # optional\nmcp: full");
	expect(parseBotFile(legacy)).toEqual({
		fields: {
			name: "lit",
			description: "Papers: fast",
			tools: ["read", "grep"],
			model: undefined,
			mcpAccess: undefined,
			systemPrompt: "Do the job.",
		},
		issues: [],
	});
	expect(parseAgentMarkdown(legacy)?.tools).toEqual(["read", "grep"]);
	// Missing tools keeps the old default; an empty tools line keeps the old empty list.
	expect(parseBotFile(file("name: a")).fields?.tools).toEqual(["read"]);
	expect(parseBotFile(file("name: a\ntools:")).fields?.tools).toEqual([]);
	// Unknown mcp values stay silently unset, exactly like the old parser.
	expect(parseBotFile(file("name: a\nmcp: everything")).issues).toEqual([]);
});

it("parses every new field from a standard YAML header", () => {
	const parsed = parseBotFile(
		file(
			[
				"id: lit-bot",
				"name: Literature",
				"description: Finds papers",
				"tools: [read, research_search_sources]",
				"model: anthropic/claude-x",
				"memory: global",
				"avatar: dragonfly",
				"playbooks: [quick-check, deep-read]",
				"schedule:",
				"  - name: Morning scan",
				"    task: Look for new preprints",
				"    frequency: daily",
				'    time: "08:30"',
				"  - name: Weekly digest",
				"    task: Summarise the week",
				"    frequency: weekly",
				"    weekdays: [mon, fri]",
				'    time: "17:00"',
				"    enabled: false",
				"  - name: Watch",
				"    task: Poll the queue",
				"    frequency: hourly",
				"    everyHours: 6",
				'    time: "00:15"',
			].join("\n"),
		),
	);
	expect(parsed.issues).toEqual([]);
	expect(parsed.fields).toMatchObject({
		id: "lit-bot",
		name: "Literature",
		tools: ["read", "research_search_sources"],
		model: "anthropic/claude-x",
		memory: "global",
		avatar: "dragonfly",
		playbooks: ["quick-check", "deep-read"],
		systemPrompt: "Do the job.",
		schedule: [
			{
				name: "Morning scan",
				task: "Look for new preprints",
				frequency: "daily",
				time: "08:30",
				enabled: true,
			},
			{
				name: "Weekly digest",
				task: "Summarise the week",
				frequency: "weekly",
				weekdays: ["mon", "fri"],
				time: "17:00",
				enabled: false,
			},
			{
				name: "Watch",
				task: "Poll the queue",
				frequency: "hourly",
				everyHours: 6,
				time: "00:15",
				enabled: true,
			},
		],
	});
});

it.each([
	["memory: everywhere", "memory-invalid"],
	["schedule: nightly", "field-type"],
	['schedule:\n  - name: x\n    task: y\n    frequency: monthly\n    time: "09:00"', "schedule-invalid"],
	['schedule:\n  - name: x\n    task: y\n    frequency: daily\n    time: "25:00"', "schedule-invalid"],
	['schedule:\n  - name: x\n    task: y\n    frequency: weekly\n    time: "09:00"', "schedule-invalid"],
	[
		'schedule:\n  - name: x\n    task: y\n    frequency: hourly\n    everyHours: 5\n    time: "09:00"',
		"schedule-invalid",
	],
	[
		'schedule:\n  - name: x\n    task: y\n    frequency: daily\n    time: "09:00"\n    enabled: maybe',
		"schedule-invalid",
	],
	["playbooks:\n  nested: true", "playbooks-invalid"],
	["tools:\n  nested: true", "field-type"],
	["draft: maybe", "field-type"],
])("reports %s as %s", (header, code) => {
	const parsed = parseBotFile(file(`id: with-id\nname: a\n${header}`));
	expect(parsed.issues.map((issue) => issue.code)).toContain(code);
});

it("names the failing schedule entry and field", () => {
	const parsed = parseBotFile(
		file(
			'id: a\nname: a\nschedule:\n  - name: ok\n    task: t\n    frequency: daily\n    time: "09:00"\n  - task: t',
		),
	);
	expect(parsed.issues).toEqual([{ code: "schedule-invalid", params: { index: 1, field: "name" } }]);
	expect(parsed.fields?.schedule).toHaveLength(1);
});

it("reads a monthly entry with its day and rejects a day outside 1–31", () => {
	const head =
		'id: a\nname: a\nschedule:\n  - name: m\n    task: t\n    frequency: monthly\n    time: "09:00"\n';
	const ok = parseBotFile(file(`${head}    monthDay: 15`));
	expect(ok.issues).toEqual([]);
	expect(ok.fields?.schedule?.[0]).toMatchObject({ frequency: "monthly", monthDay: 15 });
	const bad = parseBotFile(file(`${head}    monthDay: 32`));
	expect(bad.issues).toEqual([{ code: "schedule-invalid", params: { index: 0, field: "monthDay" } }]);
});

it("explains files it cannot read instead of skipping them silently", () => {
	expect(parseBotFile("no header").issues).toEqual([{ code: "frontmatter-missing" }]);
	expect(parseBotFile(file("description: nameless")).issues).toEqual([{ code: "name-missing" }]);
	const broken = parseBotFile("---\nname: [unclosed\n---\nx");
	expect(broken.fields?.name).toBe("[unclosed");
	// Files the host writes always carry an id and are whole YAML documents.
	expect(parseBotFile("---\nid: x\nname: [unclosed\n---\nx").issues[0]?.code).toBe("yaml-invalid");
});

it("keeps old fields on the old rules without an id and reads the whole file as YAML with one", () => {
	const blockTools = "name: a\ntools:\n  - read\n  - bash";
	// Old rule: a block list under `tools:` gives an empty tool list (no permission widening).
	expect(parseBotFile(file(blockTools)).fields?.tools).toEqual([]);
	expect(parseBotFile(file(`id: a\n${blockTools}`)).fields?.tools).toEqual(["read", "bash"]);
	// Old files: keys named like new fields stay unknown keys, exactly as before (no errors, no draft).
	for (const extra of [
		"memory: global\ndraft: true",
		"memory: nonsense",
		"id: My Agent",
		"id:",
		"schedule: daily",
	])
		expect(parseBotFile(file(`name: a\n${extra}`))).toEqual({
			fields: expect.objectContaining({ name: "a" }),
			issues: [],
		});
	expect(parseBotFile(file("name: a\nmemory: global\ndraft: true")).fields).not.toHaveProperty("draft");
});
