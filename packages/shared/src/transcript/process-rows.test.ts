import { describe, expect, it } from "vitest";
import type { ChatRow } from "./chat-rows";
import { groupProcessRows } from "./process-rows";
import type { UIMessage, UIToolCall } from "./types";

const tool = (name: string, key: string, state: UIToolCall["state"] = "done"): UIToolCall => ({
	key,
	id: key,
	name,
	args: "{}",
	output: "",
	state,
});

const user = (id: string): ChatRow => ({
	kind: "message",
	key: id,
	message: { kind: "user", id, text: "hi", images: [], timestamp: 1 },
	metaInGroup: false,
	showActions: false,
	streaming: false,
});

const text = (id: string): ChatRow => ({
	kind: "message",
	key: id,
	message: { kind: "assistant", id, text: "done", thinking: "", tools: [], timestamp: 2 },
	metaInGroup: true,
	showActions: true,
	streaming: false,
});

const stoppedTextForDivider = (id: string): ChatRow => {
	const row = text(id);
	if (row.kind === "message" && row.message.kind === "assistant")
		row.message = { ...row.message, stopped: true };
	return row;
};

const progress = (id: string, status: string): ChatRow => {
	const message: UIMessage = {
		kind: "assistant",
		id,
		text: "",
		thinking: "",
		tools: [],
		timestamp: 2,
		progress: { text: status, kind: "update" },
	};
	return {
		kind: "message",
		key: `${id}:progress`,
		message,
		metaInGroup: true,
		showActions: false,
		streaming: false,
	};
};

const meta = (key: string, tools: UIToolCall[], working = false, statusText?: string): ChatRow => ({
	kind: "metaGroup",
	key,
	items: [{ thinking: "", tools }],
	working,
	endImmediately: !working,
	subagentCount: 0,
	...(statusText ? { statusText } : {}),
});

describe("groupProcessRows", () => {
	it("folds consecutive stage notes and tool groups into one process segment", () => {
		const rows = [
			user("u1"),
			progress("a1", "先读文件"),
			meta("g1", [tool("read", "t1"), tool("read", "t2")]),
			progress("a2", "开始修改"),
			meta("g2", [tool("edit", "t3"), tool("bash", "t4")]),
			text("a3"),
		];
		const out = groupProcessRows(rows);
		expect(out.map((r) => r.kind)).toEqual(["message", "process", "message"]);
		const seg = out[1];
		if (seg?.kind !== "process") throw new Error("expected process segment");
		expect(seg.rows).toHaveLength(4);
		expect(seg.stages).toBe(2);
		expect(seg.tools).toBe(4);
		expect(seg.working).toBe(false);
		expect(seg.latestStage?.text).toBe("开始修改");
		expect(seg.categories.map((c) => `${c.category}:${c.count}`)).toEqual(["read:2", "edit:1", "bash:1"]);
	});

	it("marks finished process sections in the active user turn for neutral headings", () => {
		const rows = [user("u1"), progress("a1", "检索文献"), meta("g1", [tool("read", "t1")]), text("a1")];
		const out = groupProcessRows(rows, true);
		const seg = out.find((row) => row.kind === "process");
		expect(seg?.kind === "process" && seg.turnActive).toBe(true);

		const previousTurn = groupProcessRows(
			[user("u1"), meta("g1", [tool("read", "t1")]), text("a1"), user("u2")],
			true,
		);
		const previous = previousTurn.find((row) => row.kind === "process");
		expect(previous?.kind === "process" && previous.turnActive).toBe(false);
	});

	it("aggregates context evaporation notices across a turn", () => {
		const system = (key: string, count: number): ChatRow => ({
			kind: "message",
			key,
			message: { kind: "system", id: key, text: "", timestamp: 1, evaporated: { count } },
			metaInGroup: false,
			showActions: false,
			streaming: false,
		});
		const out = groupProcessRows([user("u1"), system("e1", 3), text("a1"), system("e2", 4), user("u2")]);
		const events = out.filter((row) => row.kind === "message" && row.message.kind === "system");
		expect(events).toHaveLength(1);
		expect(
			events[0]?.kind === "message" &&
				events[0].message.kind === "system" &&
				events[0].message.evaporated?.count,
		).toBe(7);
	});

	it("adds one session event divider after a live stopped assistant row", () => {
		const out = groupProcessRows([user("u1"), stoppedTextForDivider("a1")]);
		const events = out.filter((row) => row.kind === "message" && row.message.kind === "system");
		expect(events).toHaveLength(1);
		expect(
			events[0]?.kind === "message" &&
				events[0].message.kind === "system" &&
				events[0].message.sessionEvent?.type,
		).toBe("aborted");
	});

	it("keeps a lone tool group as a plain row and carries live status when working", () => {
		const lone = groupProcessRows([user("u1"), meta("g1", [tool("read", "t1")]), text("a1")]);
		expect(lone.map((r) => r.kind)).toEqual(["message", "metaGroup", "message"]);

		const live = groupProcessRows([
			user("u2"),
			progress("a2", "检索中"),
			meta("g2", [tool("grep", "t2", "running")], true, "正在搜索 src"),
		]);
		const seg = live[1];
		if (seg?.kind !== "process") throw new Error("expected process segment");
		expect(seg.working).toBe(true);
		expect(seg.statusText).toBe("正在搜索 src");
	});

	it("never swallows conclusion rows (user, text, turnDiff)", () => {
		const turnDiff: ChatRow = {
			kind: "turnDiff",
			key: "turn-diff-0",
			running: false,
			afterMetaGroup: false,
			entering: false,
		};
		const out = groupProcessRows([user("u1"), meta("g1", []), progress("a1", "x"), text("a2"), turnDiff]);
		expect(out.map((r) => r.kind)).toEqual(["message", "process", "message", "turnDiff"]);
	});

	it("merges tool phase -> subagent run -> delivery tool phase into one unified process segment", () => {
		const subagentRow: ChatRow = {
			kind: "message",
			key: "sa1",
			message: {
				kind: "subagent",
				id: "sa1",
				timestamp: 2,
				runs: [
					{
						key: "r1",
						agent: "review",
						from: "main",
						to: "review",
						task: "独立复核",
						status: "done",
					},
				],
			},
			metaInGroup: false,
			showActions: false,
			streaming: false,
		};
		const out = groupProcessRows([
			user("u1"),
			meta("g1", [tool("read", "t1")]),
			subagentRow,
			meta("g2", [tool("deliver_artifact", "t2")]),
			text("a3"),
		]);
		expect(out.map((r) => r.kind)).toEqual(["message", "process", "message"]);
		const seg = out[1];
		if (seg?.kind !== "process") throw new Error("expected unified process segment");
		expect(seg.rows).toHaveLength(3);
		expect(seg.tools).toBe(2);
		expect(seg.subagents).toBe(1);
		expect(seg.working).toBe(false);
	});

	it("keeps standalone subagent rows ungrouped and marks working when a subagent is running", () => {
		const runningSubagent: ChatRow = {
			kind: "streamingSubagents",
			key: "streaming-subagents",
			runs: [{ key: "r2", agent: "literature", task: "检索文献", status: "running" }],
		};
		const standalone = groupProcessRows([user("u1"), runningSubagent]);
		expect(standalone.map((r) => r.kind)).toEqual(["message", "streamingSubagents"]);

		const live = groupProcessRows([user("u2"), meta("g1", [tool("read", "t1")]), runningSubagent]);
		expect(live.map((r) => r.kind)).toEqual(["message", "process"]);
		expect(live[1]?.kind === "process" && live[1].working).toBe(true);
	});

	it("never merges subagent process rows across separate turns", () => {
		const sa = (id: string): ChatRow => ({
			kind: "message",
			key: id,
			message: {
				kind: "subagent",
				id,
				timestamp: 2,
				runs: [{ key: `r-${id}`, agent: "review", task: "复核", status: "done" }],
			},
			metaInGroup: false,
			showActions: false,
			streaming: false,
		});
		const out = groupProcessRows([
			user("u1"),
			meta("g1", [tool("read", "t1")]),
			sa("sa1"),
			text("a1"),
			user("u2"),
			meta("g2", [tool("edit", "t2")]),
			sa("sa2"),
			text("a2"),
		]);
		expect(out.map((r) => r.kind)).toEqual([
			"message",
			"process",
			"message",
			"message",
			"process",
			"message",
		]);
		const seg1 = out[1];
		const seg2 = out[4];
		if (seg1?.kind !== "process" || seg2?.kind !== "process") throw new Error("expected 2 process segments");
		expect(seg1.rows).toHaveLength(2);
		expect(seg2.rows).toHaveLength(2);
	});

	it("preserves domain metadata messages for their installed UI owner between process segments", () => {
		const taskView: ChatRow = {
			kind: "message",
			key: "tv1",
			message: {
				kind: "assistant",
				id: "tv1",
				text: "",
				thinking: "",
				tools: [],
				timestamp: 2,
				taskView: {
					version: 2,
					revision: 1,
					activeTaskId: null,
					selectionRequired: false,
					tasks: [],
					limits: { stageCalls: 0, totalCalls: 0 },
				},
			},
			metaInGroup: true,
			showActions: false,
			streaming: false,
		};
		const out = groupProcessRows([
			user("u1"),
			progress("a1", "规划"),
			meta("g1", [tool("task_plan", "t1")]),
			taskView,
			progress("a2", "执行"),
			meta("g2", [tool("bash", "t2")]),
			text("a3"),
		]);
		expect(out.map((row) => row.kind)).toEqual(["message", "process", "message", "process", "message"]);
		expect(out[2]).toBe(taskView);
		for (const index of [1, 3]) {
			const segment = out[index];
			if (segment?.kind !== "process") throw new Error("expected process segment");
			expect(segment.rows).toHaveLength(2);
			expect(segment.stages).toBe(1);
		}
	});

	it("does not select domain snapshots inside host process grouping", () => {
		const snapshot = {
			kind: "assistant" as const,
			id: "old",
			text: "",
			thinking: "",
			tools: [],
			timestamp: 2,
			taskView: {
				version: 2 as const,
				revision: 1,
				activeTaskId: "t",
				selectionRequired: false,
				tasks: [],
				limits: { stageCalls: 48, totalCalls: 192 },
			},
		};
		const folded: ChatRow = {
			kind: "message",
			key: "old",
			message: snapshot,
			metaInGroup: true,
			showActions: false,
			streaming: false,
		};
		const shown: ChatRow = {
			kind: "message",
			key: "latest",
			message: { ...snapshot, id: "latest" },
			metaInGroup: true,
			showActions: false,
			streaming: false,
			taskPlacement: "show",
		};
		const out = groupProcessRows([user("u1"), progress("a1", "规划"), folded, shown, text("done")]);
		expect(out.map((row) => (row.kind === "message" ? row.key : row.kind))).toEqual([
			"u1",
			"process",
			"old",
			"latest",
			"done",
		]);
	});
});

describe("P14 Stopped", () => {
	const stoppedText = (id: string): ChatRow => {
		const row = text(id);
		if (row.kind === "message" && row.message.kind === "assistant")
			row.message = { ...row.message, stopped: true };
		return row;
	};
	it("停止轮的过程段末尾标记已停止（单个折叠组也包成段）", () => {
		const out = groupProcessRows([user("u1"), meta("m1", [tool("read", "t1")]), stoppedText("a1")]);
		const seg = out[1];
		expect(seg?.kind).toBe("process");
		expect(seg?.kind === "process" && seg.stopped).toBe(true);
	});
	it("正常结束不标记", () => {
		const out = groupProcessRows([user("u1"), meta("m1", [tool("read", "t1")]), text("a1")]);
		expect(out[1]?.kind).toBe("metaGroup");
	});
	it("仍在工作的段不标记", () => {
		const out = groupProcessRows([meta("m1", [tool("read", "t1", "running")], true), stoppedText("a1")]);
		expect(out[0]?.kind === "process" && out[0].stopped).toBeFalsy();
	});
});
