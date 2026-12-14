import type { SessionEvent, SessionMeta, TodoItem } from "@drone/shared";
import { describe, expect, it, vi } from "vitest";
import { bridgeBackendEvents } from "../events-bridge";
import type { DroneEvent, NshHostContext, SessionDetail } from "../types";
import { createSessionHandlers } from "./sessions";

type StreamDeltaEvent = Extract<DroneEvent, { type: "stream_delta" }>;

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

function createSessionsGetHarness(getTodos: (sessionId: string) => Promise<TodoItem[]>) {
	const meta: SessionMeta = {
		sessionId: "s1",
		name: "Todo session",
		cwd: "/tmp/project",
		createdAt: 1000,
		modifiedAt: 2000,
		messageCount: 1,
		active: false,
	};
	const getTodosMock = vi.fn(getTodos);
	const sessions: Partial<NonNullable<NshHostContext["backend"]["sessions"]>> = {
		listAllSessions: async () => [meta],
		listActiveSessionRuntime: () => [],
		listArchivedSessionIds: async () => [],
		getSessionMessages: async () => [],
		listPendingAsks: () => [],
		getTodos: getTodosMock,
	};
	const ctx: NshHostContext = {
		backend: {
			sessions: sessions as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
		agentDir: "/tmp/agent",
		defaultCwd: "/tmp/project",
		workspaceRoots: new Set(["/tmp/project"]),
		emitEvent: () => undefined,
	};
	const handlers = createSessionHandlers(ctx);
	return { get: handlers["sessions.get"], getTodosMock };
}

describe("nsh-host live todos", () => {
	it("emits stream_delta with todos on successful todo tool_execution_end (including empty clear)", () => {
		const harness = createEventHarness();
		const todos: TodoItem[] = [
			{ content: "阅读代码", status: "completed" },
			{ content: "补充单测", status: "in_progress" },
		];
		harness.send({
			type: "tool_execution_end",
			toolCallId: "todo-1",
			toolName: "todo",
			isError: false,
			result: { details: { todos } },
		});
		harness.send({
			type: "tool_execution_end",
			toolCallId: "todo-2",
			toolName: "todo",
			isError: false,
			result: { details: { todos: [] } },
		});
		harness.stop();

		const deltas = harness.emitted.filter((e): e is StreamDeltaEvent => e.type === "stream_delta");
		expect(deltas).toHaveLength(2);
		expect(deltas[0]).toMatchObject({
			type: "stream_delta",
			sessionId: "s1",
			messageId: "msg_s1",
			delta: "",
			todos,
		});
		expect(deltas[1]).toMatchObject({
			type: "stream_delta",
			sessionId: "s1",
			messageId: "msg_s1",
			delta: "",
			todos: [],
		});
	});

	it("does not emit todos stream_delta when todo tool_execution_end isError is true", () => {
		const harness = createEventHarness();
		harness.send({
			type: "tool_execution_end",
			toolCallId: "todo-err",
			toolName: "todo",
			isError: true,
			result: { details: { todos: [{ content: "不应覆盖", status: "pending" }] } },
		});
		harness.stop();

		const deltas = harness.emitted.filter((e): e is StreamDeltaEvent => e.type === "stream_delta");
		expect(deltas).toHaveLength(0);
	});

	it("returns todos from sessions.getTodos in sessions.get", async () => {
		const expected: TodoItem[] = [
			{ content: "第一步", status: "completed" },
			{ content: "第二步", status: "pending" },
		];
		const { get, getTodosMock } = createSessionsGetHarness(async () => expected);
		if (!get) throw new Error("Missing sessions.get handler");
		const detail = (await get("s1")) as SessionDetail;
		expect(getTodosMock).toHaveBeenCalledWith("s1");
		expect(detail.todos).toEqual(expected);
	});

	it("degrades to empty todos array when sessions.getTodos rejects", async () => {
		const { get } = createSessionsGetHarness(async () => {
			throw new Error("disk read failed");
		});
		if (!get) throw new Error("Missing sessions.get handler");
		const detail = (await get("s1")) as SessionDetail;
		expect(detail.todos).toEqual([]);
	});
});
