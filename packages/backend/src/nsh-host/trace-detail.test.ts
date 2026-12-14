import type { SessionEvent } from "@drone/shared";
import { describe, expect, it, vi } from "vitest";
import { mapSessionMessages, toolStep } from "./conversation-trace";
import { bridgeBackendEvents } from "./events-bridge";
import { formatThinkingDetail, formatToolArgsSummary } from "./trace-detail";
import type { DroneEvent, NshHostContext, ProcessTraceStep } from "./types";

type TraceStageEvent = DroneEvent & {
	type: "tool_stage";
	steps?: ProcessTraceStep[];
};

describe("formatToolArgsSummary", () => {
	it("formats bash commands while redacting secrets and keeping readable paths", () => {
		const summary = formatToolArgsSummary("bash", {
			command:
				"curl -H 'Authorization: Bearer secret_abc123' https://api.example.com/v1 && ls packages/backend/src",
		});
		expect(summary).toContain("$ curl");
		expect(summary).toContain("packages/backend/src");
		expect(summary).not.toContain("secret_abc123");
		expect(summary).toContain("[REDACTED]");
	});

	it("redacts sk- keys, token= and password= assignments", () => {
		const summary = formatToolArgsSummary("exec", {
			command: "env API=sk-1234567890abcdef token=my_tok password=my_pass python run.py",
		});
		expect(summary).toContain("python run.py");
		expect(summary).not.toContain("sk-1234567890abcdef");
		expect(summary).not.toContain("my_tok");
		expect(summary).not.toContain("my_pass");
	});

	it("extracts first effective code line for codemode and appends extra line count", () => {
		const summary = formatToolArgsSummary("codemode", {
			code: "// comment\n# another comment\nconst x = await readFile('data.csv');\nconsole.log(x);\nreturn x;",
		});
		expect(summary).toBe("const x = await readFile('data.csv'); … (+4 行)");
	});

	it("formats file paths with tail segments and line range for read/write/edit", () => {
		const summary = formatToolArgsSummary("read", {
			path: "/Users/alice/Documents/Project/packages/backend/src/nsh-host/events-bridge.ts",
			offset: 10,
			limit: 50,
		});
		expect(summary).toBe("…/src/nsh-host/events-bridge.ts (L10–59)");
		expect(formatToolArgsSummary("edit", { file_path: "src/app.ts" })).toBe("src/app.ts");
	});

	it("formats search, capability lookup, subagent and generic tool args (including JSON strings)", () => {
		expect(formatToolArgsSummary("grep", { pattern: "toolStep", path: "packages/backend/src" })).toBe(
			"toolStep · packages/backend/src",
		);
		expect(formatToolArgsSummary("capability_load", { names: ["literature", "bioinfo"] })).toBe(
			"literature, bioinfo",
		);
		expect(formatToolArgsSummary("subagent", { bot: "ant", task: "核对参考文献年份" })).toBe(
			"@ant: 核对参考文献年份",
		);
		expect(
			formatToolArgsSummary("literature_search", JSON.stringify({ doi: "10.1038/s41586-024-00001-x" })),
		).toBe("10.1038/s41586-024-00001-x");
	});
});

describe("formatThinkingDetail", () => {
	it("preserves newlines, redacts secrets, and truncates past 1500 chars", () => {
		const detail = formatThinkingDetail("第一步：检查配置\n第二步：避开 sk-abcdef1234567890 密钥");
		expect(detail).toContain("第一步：检查配置\n第二步：避开 [REDACTED] 密钥");
		expect(detail).not.toContain("sk-abcdef1234567890");

		const long = "思".repeat(1700);
		const truncated = formatThinkingDetail(long);
		expect(truncated?.length).toBeLessThanOrEqual(1500);
		expect(truncated?.endsWith("…")).toBe(true);
	});
});

describe("toolStep & mapSessionMessages", () => {
	it("includes arg summary on running/done and prepends it above error message", () => {
		expect(toolStep("t1", "bash", "running", undefined, { command: "npm test" }).detail).toBe("$ npm test");
		expect(toolStep("t1", "bash", "done", undefined, { command: "npm test" }).detail).toBe("$ npm test");
		expect(toolStep("t1", "bash", "error", undefined, { command: "npm test" }).detail).toBe(
			"$ npm test\n执行分析失败，请检查输入和访问权限。",
		);
	});

	it("keeps a single assistant bubble across error tool turns and pins jev steps first", () => {
		const rows = mapSessionMessages([
			{ role: "user", text: "帮我检查构建", thinking: "", tools: [], images: [], timestamp: 1 },
			{
				role: "assistant",
				text: "",
				thinking: "先跑测试看看错误",
				tools: [
					{
						id: "t1",
						name: "bash",
						args: JSON.stringify({ command: "npm test" }),
						output: "failed",
						isError: true,
					},
				],
				images: [],
				timestamp: 2,
			},
			{
				role: "assistant",
				route: { domains: ["code"], source: "rule", named: [], confidence: 1, text: "code" },
				text: "已完成修复并验证通过。",
				thinking: "二次确认结果",
				tools: [
					{
						id: "t2",
						name: "read",
						args: JSON.stringify({ path: "src/index.ts" }),
						output: "ok",
						isError: false,
					},
				],
				images: [],
				timestamp: 3,
			},
		]);

		expect(rows).toHaveLength(2);
		expect(rows[1]?.content).toBe("已完成修复并验证通过。");
		const steps = rows[1]?.processSteps ?? [];
		expect(steps[0]?.kind).toBe("jev");
		expect(
			steps.some((s) => s.kind === "thinking" && s.label === "思考过程" && s.detail === "先跑测试看看错误"),
		).toBe(true);
		expect(
			steps.some((s) => s.id === "t1" && s.status === "error" && s.detail?.startsWith("$ npm test\n")),
		).toBe(true);
		expect(steps.some((s) => s.id === "t2" && s.status === "done" && s.detail === "src/index.ts")).toBe(true);
	});
});

function createEventHarness() {
	let emitFn: ((sessionId: string, event: SessionEvent) => void) | undefined;
	const emitted: DroneEvent[] = [];
	const sessions = {
		onEvent(listener: (sessionId: string, event: SessionEvent) => void) {
			emitFn = listener;
			return () => undefined;
		},
	};
	const stop = bridgeBackendEvents(
		{ sessions: sessions as NonNullable<NshHostContext["backend"]["sessions"]> },
		(ev) => emitted.push(ev),
	);
	return {
		emitted,
		send(event: unknown) {
			emitFn?.("s1", event as SessionEvent);
		},
		stop,
	};
}

it("streams thinking deltas with durationMs and sanitized detail", () => {
	vi.useFakeTimers();
	try {
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		const harness = createEventHarness();
		harness.send({ type: "message_start", message: { role: "assistant", timestamp: 100, content: [] } });
		harness.send({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
		});
		harness.send({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "分析问题\n" },
		});
		vi.advanceTimersByTime(250);
		harness.send({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "分析问题\n定位原因" },
		});
		harness.send({ type: "agent_end", messages: [] });
		harness.stop();

		const stages = harness.emitted.filter((e): e is TraceStageEvent => e.type === "tool_stage");
		expect(stages[0]?.steps?.[0]).toMatchObject({ kind: "thinking", label: "思考中", status: "running" });
		expect(stages[1]?.steps?.[0]).toMatchObject({
			kind: "thinking",
			label: "思考中",
			status: "running",
			detail: "分析问题",
		});
		expect(stages[2]?.steps?.[0]).toMatchObject({
			kind: "thinking",
			label: "思考过程",
			status: "done",
			durationMs: 250,
			detail: "分析问题\n定位原因",
		});
	} finally {
		vi.useRealTimers();
	}
});

it("preserves cached tool args from tool_execution_start through tool_execution_end", () => {
	const harness = createEventHarness();
	harness.send({
		type: "tool_execution_start",
		toolCallId: "call-1",
		toolName: "bash",
		args: { command: "git status" },
	});
	harness.send({
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "bash",
		isError: false,
		result: {},
	});
	harness.send({ type: "agent_end", messages: [] });
	harness.stop();

	const stages = harness.emitted.filter((e): e is TraceStageEvent => e.type === "tool_stage");
	expect(stages[0]?.steps?.[0]).toMatchObject({ id: "call-1", status: "running", detail: "$ git status" });
	expect(stages[1]?.steps?.[0]).toMatchObject({ id: "call-1", status: "done", detail: "$ git status" });
});

it("emits fallback deep-thinking step when reasoning tokens exist without thinking blocks", () => {
	const harness = createEventHarness();
	harness.send({ type: "message_start", message: { role: "assistant", timestamp: 200, content: [] } });
	harness.send({
		type: "message_end",
		message: {
			role: "assistant",
			timestamp: 200,
			content: [{ type: "text", text: "答案" }],
			usage: { reasoning: 512 },
		},
	});
	harness.stop();
	const stage = harness.emitted.find((e): e is TraceStageEvent => e.type === "tool_stage");
	expect(stage?.steps?.[0]).toMatchObject({
		kind: "thinking",
		label: "深度思考",
		status: "done",
		detail: "模型已完成深度思考（512 tokens；本步未输出思考摘要）",
	});
	expect(stage?.steps?.[0]?.id).toMatch(/^think-usage-/);
});

it("finalizes dangling thinking before tool_execution_start without duplicating on message_end or agent_end", () => {
	vi.useFakeTimers();
	try {
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		const harness = createEventHarness();
		harness.send({ type: "message_start", message: { role: "assistant", timestamp: 300, content: [] } });
		harness.send({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
		});
		harness.send({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "检查文件结构" },
		});
		vi.advanceTimersByTime(180);
		harness.send({
			type: "tool_execution_start",
			toolCallId: "call-read-1",
			toolName: "read",
			args: { path: "src/app.ts" },
		});
		harness.send({
			type: "message_end",
			message: { role: "assistant", timestamp: 300, content: [] },
		});
		harness.send({ type: "agent_end", messages: [] });
		harness.stop();

		const stages = harness.emitted.filter((e): e is TraceStageEvent => e.type === "tool_stage");
		const runningId = stages[0]?.steps?.[0]?.id;
		expect(runningId).toMatch(/^think-a-.+-0-300$/);
		expect(stages[2]?.steps?.[0]).toMatchObject({
			id: runningId,
			kind: "thinking",
			label: "思考过程",
			status: "done",
			durationMs: 180,
			detail: "检查文件结构",
		});
		expect(stages[3]?.steps?.[0]).toMatchObject({
			id: "call-read-1",
			status: "running",
			detail: "src/app.ts",
		});
		expect(stages).toHaveLength(4);
	} finally {
		vi.useRealTimers();
	}
});

it("finalizes dangling thinking on assistant message_end", () => {
	vi.useFakeTimers();
	try {
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		const harness = createEventHarness();
		harness.send({ type: "message_start", message: { role: "assistant", timestamp: 400, content: [] } });
		harness.send({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "先核对假设" },
		});
		vi.advanceTimersByTime(120);
		harness.send({
			type: "message_end",
			message: { role: "assistant", timestamp: 400, content: [{ type: "text", text: "完成" }] },
		});
		harness.stop();

		const stages = harness.emitted.filter((e): e is TraceStageEvent => e.type === "tool_stage");
		const runningId = stages[0]?.steps?.[0]?.id;
		expect(runningId).toMatch(/^think-a-.+-0-400$/);
		expect(stages[0]?.steps?.[0]).toMatchObject({
			id: runningId,
			label: "思考中",
			status: "running",
		});
		expect(stages[1]?.steps?.[0]).toMatchObject({
			id: runningId,
			kind: "thinking",
			label: "思考过程",
			status: "done",
			durationMs: 120,
			detail: "先核对假设",
		});
	} finally {
		vi.useRealTimers();
	}
});

it("finalizes dangling thinking on agent_end before stream done", () => {
	vi.useFakeTimers();
	try {
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		const harness = createEventHarness();
		harness.send({ type: "message_start", message: { role: "assistant", timestamp: 500, content: [] } });
		harness.send({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
		});
		harness.send({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "中途结束的思考" },
		});
		vi.advanceTimersByTime(90);
		harness.send({ type: "agent_end", messages: [] });
		harness.stop();

		const lastTwo = harness.emitted.slice(-2);
		expect(lastTwo[0]).toMatchObject({
			type: "tool_stage",
			stage: "思考过程",
			phase: "done",
			steps: [
				{
					id: expect.stringMatching(/^think-a-.+-0-500$/),
					kind: "thinking",
					label: "思考过程",
					status: "done",
					durationMs: 90,
					detail: "中途结束的思考",
				},
			],
		});
		expect(lastTwo[1]).toMatchObject({ type: "stream_delta", done: true });
	} finally {
		vi.useRealTimers();
	}
});
