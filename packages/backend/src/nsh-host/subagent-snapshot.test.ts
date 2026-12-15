import type { SessionEvent } from "@drone/shared";
import { describe, expect, it } from "vitest";
import type { BackendServices } from "../create-backend";
import { bridgeBackendEvents } from "./events-bridge";
import { formatSubagentTaskSummary, resolveSubagentRoleName } from "./subagent-snapshot";
import type { DroneEvent, SubagentHandoffSnapshot } from "./types";

describe("subagent snapshot role mapping and task formatting", () => {
	it("maps botIds to concrete Chinese role names instead of hardcoded '子助手'", () => {
		expect(resolveSubagentRoleName("literature")).toBe("文献助手");
		expect(resolveSubagentRoleName("review")).toBe("审稿助手");
		expect(resolveSubagentRoleName("analysis")).toBe("分析助手");
		expect(resolveSubagentRoleName("knowledge")).toBe("知识助手");
		expect(resolveSubagentRoleName("butterfly")).toBe("文献助手");
		expect(resolveSubagentRoleName("custom-bot")).toBe("custom-bot");
	});

	it("cleans newlines and truncates task summary to <= 48 chars", () => {
		const raw =
			"\n# 检索近五年单细胞转录组在肿瘤免疫微环境中的空间异质性研究进展并系统整理关键基因标记表与核心参考文献及实验方法细节。\n第二句忽略。";
		const formatted = formatSubagentTaskSummary(raw);
		expect(formatted.includes("\n")).toBe(false);
		expect(formatted.length).toBeLessThanOrEqual(48);
		expect(formatted.endsWith("…")).toBe(true);
		expect(formatSubagentTaskSummary("", "检索 PubMed 摘要")).toBe("检索 PubMed 摘要");
	});
});

describe("subagent live telemetry streaming", () => {
	it("streams subagent_handoff with roleName, task, startedAt, and live currentStep updates", () => {
		let listener: ((sessionId: string, event: SessionEvent) => void) | undefined;
		const backend: Partial<BackendServices> = {
			sessions: {
				onEvent: (fn: (sessionId: string, event: SessionEvent) => void) => {
					listener = fn;
					return () => undefined;
				},
			} as unknown as BackendServices["sessions"],
		};
		const events: DroneEvent[] = [];
		const detach = bridgeBackendEvents(backend, (e) => events.push(e));
		try {
			listener?.("parent-1", {
				type: "subagent_run",
				run: {
					agent: "literature",
					childSessionId: "child-lit-1",
					status: "running",
					task: "检索 2024-2026 CRISPR 脱靶效应综述\n并汇总前 10 篇",
					content: "",
				},
			} as unknown as SessionEvent);
			listener?.("child-lit-1", {
				type: "tool_execution_start",
				toolCallId: "tc-1",
				toolName: "knowledge_search",
				args: { query: "CRISPR" },
			} as unknown as SessionEvent);
			listener?.("child-lit-1", {
				type: "message_update",
				message: {} as never,
				assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
			} as unknown as SessionEvent);
			listener?.("parent-1", {
				type: "subagent_lifecycle",
				runId: "run-1",
				dispatchId: "disp-1",
				parentSessionId: "parent-1",
				childSessionId: "child-lit-1",
				botName: "literature",
				lifecycleState: "completed",
				revision: 2,
				resumable: false,
				summary: "已完成 10 篇文献汇总",
			} as unknown as SessionEvent);

			const handoffEvents = events.filter(
				(e): e is Extract<DroneEvent, { type: "subagent_handoff" }> => e.type === "subagent_handoff",
			);
			expect(handoffEvents.length).toBeGreaterThanOrEqual(4);
			const initial = handoffEvents[0]?.handoff as SubagentHandoffSnapshot;
			expect(initial.roleName).toBe("文献助手");
			expect(initial.title).toBe("文献助手");
			expect(initial.task).toContain("检索 2024-2026 CRISPR");
			expect(typeof initial.startedAt).toBe("number");
			expect(handoffEvents.some((e) => e.handoff.currentStep === "正在调用 knowledge_search…")).toBe(true);
			expect(handoffEvents.some((e) => e.handoff.currentStep === "正在思考…")).toBe(true);
			const final = handoffEvents.at(-1)?.handoff;
			expect(final?.status).toBe("completed");
			expect(final?.currentStep).toBeUndefined();

			// Late child event after completion must not re-attach a stale currentStep
			const countBeforeLate = events.length;
			listener?.("child-lit-1", {
				type: "tool_execution_start",
				toolCallId: "tc-late",
				toolName: "stale_tool",
				args: {},
			} as unknown as SessionEvent);
			expect(events.slice(countBeforeLate).filter((e) => e.type === "subagent_handoff")).toHaveLength(0);
		} finally {
			detach();
		}
	});
});
