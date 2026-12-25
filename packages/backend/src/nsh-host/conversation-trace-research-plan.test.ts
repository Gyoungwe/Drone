import { expect, it } from "vitest";
import { readSessionMessagesFromContent } from "../session/messages";
import { mapSessionMessages, toolStep } from "./conversation-trace";

it("labels research_plan accurately without matching /search/ and preserves planId in args and details", () => {
	const claim = toolStep("rp1", "research_plan", "running", undefined, {
		action: "claim",
		planId: "plan-alpha",
		brief: "secret-brief-do-not-leak",
	});
	expect(claim.label).toBe("研究计划");
	expect(claim.detail).toBe("claim · planId=plan-alpha");
	expect(JSON.stringify(claim)).not.toContain("secret-brief-do-not-leak");

	const create = toolStep("rp2", "research_plan", "done", { planId: "plan-created-1" }, { action: "create" });
	expect(create.label).toBe("研究计划");
	expect(create.detail).toBe("create · planId=plan-created-1");

	const failed = toolStep("rp3", "research_plan", "error", undefined, {
		action: "claim",
		planId: "plan-err",
	});
	expect(failed.label).toBe("研究计划");
	expect(failed.detail).toBe("claim · planId=plan-err\n研究计划失败，请检查输入和访问权限。");

	expect(toolStep("s1", "web_search", "done").label).toBe("检索资料");
	expect(toolStep("s2", "grep", "done").label).toBe("检索资料");
	expect(toolStep("s3", "find", "done").label).toBe("检索资料");
	expect(toolStep("r1", "research_notes", "done").label).toBe("调用研究工具");
});

it("preserves research_plan label and planId during mapSessionMessages replay", () => {
	const rows = mapSessionMessages([
		{
			role: "assistant",
			text: "计划已创建并认领",
			thinking: "",
			images: [],
			timestamp: 10,
			tools: [
				{
					id: "t-create",
					name: "research_plan",
					args: JSON.stringify({ action: "create", title: "Swarm Plan" }),
					output: JSON.stringify({ ok: true, planId: "plan-replay-1" }),
					isError: false,
				},
				{
					id: "t-claim",
					name: "research_plan",
					args: JSON.stringify({ action: "claim", planId: "plan-replay-1", ticketId: "T-1" }),
					output: "{}",
					isError: false,
				},
			],
		},
	]);
	const steps = rows[0]?.processSteps ?? [];
	expect(steps).toHaveLength(2);
	expect(steps[0]).toMatchObject({ label: "研究计划", detail: "create · planId=plan-replay-1" });
	expect(steps[1]).toMatchObject({ label: "研究计划", detail: "claim · planId=plan-replay-1" });
});

const CAPABILITY_REPLAY_ENTRIES: ReadonlyArray<Record<string, unknown>> = [
	{ type: "session", id: "s-cap", version: 3, timestamp: "2026-12-25T00:00:00Z", cwd: "/tmp" },
	{
		type: "message",
		id: "e1",
		parentId: null,
		timestamp: "2026-12-25T00:00:01Z",
		message: { role: "user", content: [{ type: "text", text: "启动研究计划" }], timestamp: 1000 },
	},
	{
		type: "message",
		id: "e2",
		parentId: "e1",
		timestamp: "2026-12-25T00:00:02Z",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc-1", name: "codemode", arguments: { code: "research_plan()" } }],
			timestamp: 2000,
		},
	},
	{
		type: "message",
		id: "e3",
		parentId: "e2",
		timestamp: "2026-12-25T00:00:03Z",
		message: {
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "codemode",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: 3000,
		},
	},
	{
		type: "message",
		id: "e4",
		parentId: "e3",
		timestamp: "2026-12-25T00:00:04Z",
		message: { role: "assistant", content: [{ type: "text", text: "已完成编排" }], timestamp: 4000 },
	},
	{
		type: "custom",
		id: "e5",
		parentId: "e4",
		timestamp: "2026-12-25T00:00:05Z",
		customType: "drone:capability/loaded/v1",
		data: {
			v: 1,
			turnId: "turn-1",
			kind: "extension-tool",
			name: "research_plan",
			source: "pi-bots",
			count: 2,
			status: "done",
		},
	},
	{
		type: "custom",
		id: "e6",
		parentId: "e5",
		timestamp: "2026-12-25T00:00:05Z",
		customType: "drone:capability/loaded/v1",
		data: { v: 1, turnId: "turn-1", kind: "skill", name: "../bad", source: "x", count: 1, status: "done" },
	},
	{
		type: "message",
		id: "e7",
		parentId: "e6",
		timestamp: "2026-12-25T00:00:06Z",
		message: { role: "user", content: [{ type: "text", text: "下一轮" }], timestamp: 6000 },
	},
	{
		type: "message",
		id: "e8",
		parentId: "e7",
		timestamp: "2026-12-25T00:00:07Z",
		message: { role: "assistant", content: [{ type: "text", text: "好的" }], timestamp: 7000 },
	},
];

it("replays drone:capability/loaded/v1 entries in mapSessionMessages including codemode post-turn flushes", () => {
	const jsonl = CAPABILITY_REPLAY_ENTRIES.map((item) => JSON.stringify(item)).join("\n");
	const rows = mapSessionMessages(readSessionMessagesFromContent(jsonl));
	expect(rows).toHaveLength(4);
	expect(rows[1]?.content).toBe("已完成编排");
	expect(rows[1]?.processSteps).toContainEqual({
		id: "cap:turn-1:extension-tool:pi-bots:research_plan",
		kind: "tool",
		label: "research_plan",
		status: "done",
		capability: { kind: "extension-tool", name: "research_plan", source: "pi-bots", count: 2 },
	});
	expect(rows[3]?.content).toBe("好的");
	expect(rows[3]?.processSteps).toBeUndefined();
});

it("hardens research_plan arg/detail sanitization and case normalization", () => {
	expect(
		toolStep("rp-case", "RESEARCH_PLAN", "done", { snapshot: { plan: { planId: "plan-snap-1" } } }).label,
	).toBe("研究计划");
	expect(
		toolStep("rp-snap", "RESEARCH_PLAN", "done", {
			planId: "",
			snapshot: { plan: { planId: " plan-snap-1 " } },
		}).detail,
	).toBe("planId=plan-snap-1");
	expect(
		toolStep(
			"rp-spoof",
			"research_plan",
			"done",
			{ ticket: { planId: "plan-real" } },
			{ action: "planId=fake" },
		).detail,
	).toBe("planId=plan-real");
	const badRaw = toolStep(
		"rp-raw",
		"research_plan",
		"running",
		undefined,
		'{"action":"create","brief":"SECRET_BRIEF',
	);
	expect(badRaw.detail).toBeUndefined();
	const badPath = toolStep("rp-path", "research_plan", "running", undefined, {
		action: "claim",
		planId: "/Users/alice/secret",
	});
	expect(badPath.detail).toBe("claim");
	expect(JSON.stringify(badPath)).not.toContain("/Users/alice");
	expect(
		toolStep("rp-sec", "research_plan", "done", { planId: "sk-1234567890abcdef" }).detail,
	).toBeUndefined();
});

it("keeps post-turn capability attached across session_event and deduplicates repeated entries", () => {
	const withModelChange = [
		...CAPABILITY_REPLAY_ENTRIES.slice(0, 6),
		{
			type: "custom",
			id: "e5b",
			parentId: "e5",
			timestamp: "2026-12-25T00:00:05Z",
			customType: "drone:capability/loaded/v1",
			data: {
				v: 1,
				turnId: "turn-1",
				kind: "extension-tool",
				name: "research_plan",
				source: "pi-bots",
				count: 3,
				status: "done",
			},
		},
		{
			type: "model_change",
			id: "e6m",
			parentId: "e5b",
			timestamp: "2026-12-25T00:00:05Z",
			provider: "openai",
			modelId: "gpt-5",
		},
		{ ...CAPABILITY_REPLAY_ENTRIES[7], parentId: "e6m" },
		CAPABILITY_REPLAY_ENTRIES[8],
	];
	const rows = mapSessionMessages(
		readSessionMessagesFromContent(withModelChange.map((x) => JSON.stringify(x)).join("\n")),
	);
	const capSteps = (rows[1]?.processSteps ?? []).filter((s) => s.id?.startsWith("cap:"));
	expect(capSteps).toHaveLength(1);
	expect(capSteps[0]?.capability?.count).toBe(3);
	expect(rows[3]?.processSteps).toBeUndefined();
});
