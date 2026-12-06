import type { AgentSessionEvent } from "@drone/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { useTranscriptStore } from "./transcript";

describe("T804a optimistic todo sync and history backfill", () => {
	beforeEach(() => {
		useTranscriptStore.setState({ bySession: {} });
	});

	it("optimistically updates todos on tool_execution_start and tool_execution_update for todo/write_todos/task_plan", () => {
		const store = useTranscriptStore.getState();
		store.applyEvent("s-todo", {
			type: "tool_execution_start",
			toolCallId: "tc-1",
			toolName: "todo",
			args: {
				todos: [
					{ content: "读取样本表", status: "in_progress" },
					{ content: "绘制火山图", status: "pending" },
				],
			},
		} as unknown as AgentSessionEvent);
		expect(useTranscriptStore.getState().bySession["s-todo"]?.todos).toEqual([
			{ content: "读取样本表", status: "in_progress" },
			{ content: "绘制火山图", status: "pending" },
		]);

		store.applyEvent("s-plan", {
			type: "tool_execution_start",
			toolCallId: "tc-2",
			toolName: "task_plan",
			args: {
				milestones: [
					{ title: "数据质控", status: "done" },
					{ title: "差异表达分析", status: "active" },
				],
			},
		} as unknown as AgentSessionEvent);
		expect(useTranscriptStore.getState().bySession["s-plan"]?.todos).toEqual([
			{ content: "数据质控", status: "completed" },
			{ content: "差异表达分析", status: "in_progress" },
		]);

		store.applyEvent("s-write", {
			type: "tool_execution_update",
			toolCallId: "tc-3",
			toolName: "write_todos",
			args: { items: [{ title: "核对引文", status: "pending" }] },
			partialResult: {},
		} as unknown as AgentSessionEvent);
		expect(useTranscriptStore.getState().bySession["s-write"]?.todos).toEqual([
			{ content: "核对引文", status: "pending" },
		]);
	});

	it("backfills todos from history messages when backend getTodos returns empty", () => {
		const store = useTranscriptStore.getState();
		store.loadHistory("s-hist", [
			{
				kind: "assistant",
				id: "m1",
				text: "已规划步骤",
				thinking: "",
				timestamp: 1000,
				tools: [
					{
						key: "k1",
						id: "tc1",
						name: "todo",
						args: JSON.stringify({
							todos: [
								{ content: "步骤一", status: "completed" },
								{ content: "步骤二", status: "in_progress" },
							],
						}),
						output: "ok",
						state: "done",
					},
				],
			},
		]);
		expect(useTranscriptStore.getState().bySession["s-hist"]?.todos).toEqual([
			{ content: "步骤一", status: "completed" },
			{ content: "步骤二", status: "in_progress" },
		]);

		store.loadTodos("s-hist", []);
		expect(useTranscriptStore.getState().bySession["s-hist"]?.todos).toEqual([
			{ content: "步骤一", status: "completed" },
			{ content: "步骤二", status: "in_progress" },
		]);
	});
});

describe("T804a todo malformed payload & session isolation guards", () => {
	beforeEach(() => {
		useTranscriptStore.setState({ bySession: {} });
	});

	it("ignores malformed non-empty todo arrays without wiping existing todos and isolates sessions", () => {
		const store = useTranscriptStore.getState();
		store.applyEvent("s-a", {
			type: "tool_execution_start",
			toolCallId: "tc-a1",
			toolName: "todo",
			args: { todos: [{ content: "任务 A", status: "in_progress" }] },
		} as unknown as AgentSessionEvent);
		store.applyEvent("s-b", {
			type: "tool_execution_start",
			toolCallId: "tc-b1",
			toolName: "todo",
			args: { todos: [{ content: "任务 B", status: "pending" }] },
		} as unknown as AgentSessionEvent);

		// Malformed non-empty payload must not wipe s-a's existing todos
		store.applyEvent("s-a", {
			type: "tool_execution_update",
			toolCallId: "tc-a1",
			toolName: "todo",
			args: { todos: [null, { broken: true }] },
			partialResult: "partial",
		} as unknown as AgentSessionEvent);
		expect(useTranscriptStore.getState().bySession["s-a"]?.todos).toEqual([
			{ content: "任务 A", status: "in_progress" },
		]);
		expect(useTranscriptStore.getState().bySession["s-b"]?.todos).toEqual([
			{ content: "任务 B", status: "pending" },
		]);

		// Explicit empty array clears only s-a
		store.applyEvent("s-a", {
			type: "tool_execution_end",
			toolCallId: "tc-a1",
			toolName: "todo",
			isError: false,
			result: { details: { todos: [] } },
		} as unknown as AgentSessionEvent);
		expect(useTranscriptStore.getState().bySession["s-a"]?.todos).toEqual([]);
		expect(useTranscriptStore.getState().bySession["s-b"]?.todos).toEqual([
			{ content: "任务 B", status: "pending" },
		]);
	});
});
