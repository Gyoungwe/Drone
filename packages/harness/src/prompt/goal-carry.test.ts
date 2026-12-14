import type { ExtensionAPI, ExtensionContext, SessionCompactEvent } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { registerCompactionGuard } from "../compaction/index.ts";
import {
	buildProtectedStateBlock,
	COMPACTION_STATE_CUSTOM_TYPE,
	checkpointFromBranch,
	HARNESS_CHECKPOINT_CUSTOM_TYPE,
	PROTECTED_STATE_MAX_CHARS,
	registerPromptExtension,
	resolveBranchObjective,
} from "./index.ts";

function makeMockPi(
	activeTools: string[] = ["bash", "codemode", "subagent", "deliver_files", "read", "manage_task"],
) {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const appended: Array<{ type: string; data: unknown }> = [];
	const pi = {
		on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => undefined;
		},
		registerCommand: () => undefined,
		appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
		getAllTools: () => activeTools.map((name) => ({ name })),
		getActiveTools: () => activeTools,
		getCommands: () => [],
	} as unknown as ExtensionAPI;
	const emit = (event: string, payload: unknown, ctx: unknown) => {
		let last: unknown;
		for (const fn of handlers.get(event) ?? []) {
			const res = fn(payload, ctx);
			if (res !== undefined) last = res;
		}
		return last;
	};
	return { pi, emit, appended };
}

const m1222Goal = "补全 Stage 5 主图 fig5_main.png，派发 review 子智能体审核，最后用 deliver_files 交付结果";

it("preserves substantive multi-stage goal across repeated short continuations and records sourceEntryId", () => {
	const branch = [
		{ type: "message", id: "m-1222", message: { role: "user", content: m1222Goal } },
		{ type: "message", id: "m-1263", message: { role: "user", content: "继续" } },
		{ type: "message", id: "m-1265", message: { role: "user", content: "继续吧" } },
	];
	const resolved = resolveBranchObjective(branch, "ok");
	expect(resolved.objective).toBe(m1222Goal);
	expect(resolved.sourceEntryId).toBe("m-1222");
	expect(resolved.inherited).toBe(true);

	const cancelled = resolveBranchObjective(branch, "取消");
	expect(cancelled.objective).toBe("");
	expect(cancelled.cleared).toBe(true);

	const switched = resolveBranchObjective(branch, "改为整理新的文献表格 summary.csv");
	expect(switched.objective).toBe("改为整理新的文献表格 summary.csv");
	expect(switched.inherited).toBe(false);
});

it("projects pending todos, deliverables, and relevant files in checkpointFromBranch", () => {
	const branch = [
		{ type: "message", id: "m-1222", message: { role: "user", content: m1222Goal } },
		{
			type: "custom_message",
			id: "t-1",
			customType: "todo-reminder",
			content: "- [ ] 核对 Stage 5 主图 fig5_main.png\n- [ ] 派发 review 审核\n- [ ] deliver_files 交付",
		},
		{
			type: "message",
			id: "tr-1",
			message: {
				role: "toolResult",
				toolName: "deliver_files",
				isError: false,
				content: [{ type: "text", text: "Delivered report_plan.md" }],
				details: { files: ["out/report_plan.md"] },
			},
		},
	];
	const cp = checkpointFromBranch("", 1, branch, ["bash", "codemode", "subagent", "deliver_files"]);
	expect(cp.objective).toBe(m1222Goal);
	expect(cp.objectiveSourceId).toBe("m-1222");
	expect(cp.pendingItems).toEqual([
		"核对 Stage 5 主图 fig5_main.png",
		"派发 review 审核",
		"deliver_files 交付",
	]);
	expect(cp.deliverables).toContain("out/report_plan.md");
	expect(cp.relevantFiles).toContain("fig5_main.png");
	expect(cp.relevantFiles).toContain("out/report_plan.md");
	expect(cp.activeTools).toEqual(["bash", "codemode", "subagent", "deliver_files"]);
	expect(cp.protectedState).toBeDefined();
	expect((cp.protectedState ?? "").length).toBeLessThanOrEqual(PROTECTED_STATE_MAX_CHARS);
	expect(cp.protectedState).toContain("短续接不继承审批");
});

it("keeps original goal on '继续' in registerPromptExtension and re-states real active tools after compaction", () => {
	const activeTools = ["bash", "codemode", "subagent", "deliver_files", "tool_search", "manage_task"];
	const { pi, emit } = makeMockPi(activeTools);
	registerPromptExtension(pi);
	const branch: unknown[] = [
		{ type: "message", id: "m-1222", message: { role: "user", content: m1222Goal } },
		{
			type: "custom_message",
			id: "t-1",
			customType: "todo-reminder",
			content: "- [ ] 补图\n- [ ] 审核\n- [ ] 交付",
		},
	];
	const ctx = {
		model: { provider: "google", id: "gemini-4" },
		sessionManager: { getSessionId: () => "s-m1222", getBranch: () => branch },
	} as unknown as ExtensionContext;

	emit("session_start", {}, ctx);
	branch.push({ type: "message", id: "m-1263", message: { role: "user", content: "继续" } });
	emit(
		"before_agent_start",
		{ messageType: "user", prompt: "继续", systemPrompt: "BASE", systemPromptOptions: { sections: {} } },
		ctx,
	);
	emit("session_compact", {}, ctx);
	const res = emit("context", { messages: [] }, ctx) as {
		messages: Array<{ customType?: string; content?: string }>;
	};
	const injected = res.messages.find((m) => m.customType === HARNESS_CHECKPOINT_CUSTOM_TYPE);
	expect(injected?.content).toContain(m1222Goal);
	expect(injected?.content).not.toContain("### Objective\n继续");
	expect(injected?.content).toContain("bash");
	expect(injected?.content).toContain("codemode");
	expect(injected?.content).toContain("subagent");
	expect(injected?.content).toContain("deliver_files");
});

it("re-injects <=500-char protected research state block with real active tools in registerCompactionGuard", () => {
	const { pi, emit } = makeMockPi(["bash", "codemode", "subagent", "deliver_files", "manage_task"]);
	registerCompactionGuard(pi);
	const branch = [
		{ type: "message", id: "m-1222", message: { role: "user", content: m1222Goal } },
		{ type: "custom_message", id: "t-1", customType: "todo-reminder", content: "- [ ] 派发 review 审核" },
	];
	const ctx = {
		model: { provider: "google", id: "gemini-4", contextWindow: 1_000_000 },
		sessionManager: { getSessionId: () => "s-cmp", getBranch: () => branch },
		getContextUsage: () => ({ tokens: 200_000, contextWindow: 1_000_000 }),
	} as unknown as ExtensionContext;

	emit("session_start", {}, ctx);
	emit(
		"session_compact",
		{
			type: "session_compact",
			compactionEntry: {
				type: "compaction",
				id: "c1",
				parentId: null,
				timestamp: new Date().toISOString(),
				summary: "compacted",
				firstKeptEntryId: "k1",
				tokensBefore: 400_000,
			},
			fromExtension: false,
			reason: "threshold",
			willRetry: false,
		} satisfies SessionCompactEvent,
		ctx,
	);
	const res = emit("context", { messages: [] }, ctx) as {
		messages: Array<{ customType?: string; content?: string }>;
	};
	const stateMsg = res.messages.find((m) => m.customType === COMPACTION_STATE_CUSTOM_TYPE);
	expect(stateMsg?.content).toBeDefined();
	expect((stateMsg?.content ?? "").length).toBeLessThanOrEqual(PROTECTED_STATE_MAX_CHARS);
	expect(stateMsg?.content).toContain("当前活动工具(5)");
	expect(stateMsg?.content).toContain("deliver_files");
	expect(
		buildProtectedStateBlock({ objective: "x".repeat(600), deliverables: [], pendingItems: ["a"] }, ["bash"])
			.length,
	).toBeLessThanOrEqual(PROTECTED_STATE_MAX_CHARS);
});

it("does not allow an older todo toolResult to wipe out newer drone-task-status milestones", () => {
	const branch = [
		{ type: "message", id: "m-1", message: { role: "user", content: m1222Goal } },
		{
			type: "message",
			id: "tr-old-todo",
			message: {
				role: "toolResult",
				toolName: "todo",
				isError: false,
				details: { items: [{ title: "旧待办已完成", status: "done" }] },
			},
		},
		{
			type: "custom_message",
			id: "status-new",
			customType: "drone-task-status",
			details: {
				taskView: {
					tasks: [{ milestones: [{ title: "新里程碑：复核最终图表", state: "pending" }] }],
				},
			},
		},
	];
	const cp = checkpointFromBranch("", 1, branch, ["bash", "deliver_files"]);
	expect(cp.pendingItems).toContain("新里程碑：复核最终图表");
});
