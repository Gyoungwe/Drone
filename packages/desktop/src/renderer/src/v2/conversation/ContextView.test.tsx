// @vitest-environment jsdom

import type { MemoryEntries, SessionEventEnvelope, UIMessage } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contextBreakdownFixture } from "../../../../../test/fixtures/context-breakdown";
import { CONTEXT_REFRESH_EVENTS } from "../../hooks/use-context-usage";
import { translate, useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { ContextView } from "./ContextView";
import { formatTokens, segmentLabel } from "./context-model";

vi.stubGlobal("React", React);

const sampleMemoryEntries = (): MemoryEntries => ({
	projectAvailable: true,
	global: [
		{
			ref: { layer: "global", kind: "file", file: "pref.md" },
			layer: "global",
			kind: "file",
			title: "图表配色偏好：Nature 淡雅色板",
			description: "",
			body: "优先使用 Nature 色板",
			type: "user",
			author: "user",
			authorKind: "user",
			claim: "fact",
			legacy: false,
			reviewAs: "fact",
			externallyModified: false,
			userEdited: true,
			updatedAt: 200,
		},
	],
	project: [
		{
			ref: { layer: "project", kind: "file", file: "deseq2.md" },
			layer: "project",
			kind: "file",
			title: "差异表达统一使用 DESeq2（padj < 0.05）",
			description: "",
			body: "padj < 0.05",
			type: "project",
			author: "user",
			authorKind: "user",
			claim: "fact",
			legacy: false,
			reviewAs: "fact",
			externallyModified: false,
			userEdited: false,
			updatedAt: 300,
		},
	],
});

const makeCostMessage = (id: string, cost: number): UIMessage => ({
	kind: "assistant",
	id,
	text: "done",
	thinking: "",
	timestamp: 1,
	tools: [],
	usage: {
		id: `u-${id}`,
		input: 100,
		output: 50,
		cacheRead: 0,
		cacheWrite: 0,
		cost,
	},
});

function fakePi() {
	const listeners: Array<(envelope: SessionEventEnvelope) => void> = [];
	return {
		listeners,
		onEvent: vi.fn((fn: (envelope: SessionEventEnvelope) => void) => {
			listeners.push(fn);
			return () => undefined;
		}),
		getContextBreakdown: vi.fn(async () => contextBreakdownFixture()),
		getContextSegment: vi.fn(async (_sid: string, id: string) =>
			id.startsWith("mem:")
				? { text: "", images: [], withheld: true, truncated: false }
				: { text: "api_key=[redacted] 用中文回答。", images: [], withheld: false, truncated: false },
		),
		memoryEntries: vi.fn(async () => sampleMemoryEntries()),
		compact: vi.fn(async () => undefined),
	};
}

const emit = (pi: ReturnType<typeof fakePi>, type: string, sessionId = "s1") =>
	act(() => {
		for (const fn of pi.listeners) fn({ sessionId, event: { type } } as unknown as SessionEventEnvelope);
	});

/** 每个用例一份假的 window.pi（宿主只读接口 + 事件订阅）。 */
function stubPi() {
	const ref = { pi: fakePi() };
	beforeEach(() => {
		useI18nStore.setState({ language: "zh" });
		useSessionsStore.setState({ activeSessionId: "s1", cwd: "/work/proj" });
		useTranscriptStore.getState().loadHistory("s1", []);
		useUiStore.setState({ view: "chat" });
		ref.pi = fakePi();
		vi.stubGlobal("pi", ref.pi);
	});
	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		vi.stubGlobal("React", React);
	});
	return ref;
}

describe("V2 context page (T734 / T828)", () => {
	stubPi();
	it("removes redundant buckets grid, extracts standalone memory module, and omits memory from category list", async () => {
		const { container } = render(<ContextView />);
		expect(await screen.findByText("已用 38.4k / 200k")).toBeTruthy();
		expect(screen.getByText("分项为估算，已按真实用量校准")).toBeTruthy();
		expect(screen.queryByTestId("v2-ctx-buckets")).toBeNull();
		expect(screen.queryByTestId("v2-budget-guardrail")).toBeNull();

		const memCard = screen.getByTestId("v2-ctx-memory-module");
		expect(memCard.textContent).toContain("记忆模块");
		expect(memCard.textContent).toContain("540");
		expect(memCard.textContent).toContain("0.3%");
		expect(await screen.findByText("全局 1 条 · 项目 1 条")).toBeTruthy();

		const list = screen.getByTestId("v2-ctx-list");
		const rows = within(list)
			.getAllByRole("listitem")
			.map((li) => li.dataset.category);
		expect(rows).toEqual([
			"system",
			"instructions",
			"skills",
			"builtinTools",
			"extensionTools",
			"mcpTools",
			"user",
			"assistant",
			"tools",
			"reserve",
			"free",
		]);
		expect(container.querySelector(".v2-ctx-bar > span.tone-memory")).toBeTruthy();
		expect(screen.getByText("工具调用与输出")).toBeTruthy();

		fireEvent.click(within(memCard).getByRole("button", { name: "打开知识与记忆管理页" }));
		expect(useUiStore.getState().view).toBe("knowledge");
	});
});

describe("V2 context page: budget & refresh events (T734 / T828)", () => {
	const stub = stubPi();
	it("shows budget guardrail only when totalCost > 0 across normal, warn, and paused levels", async () => {
		useTranscriptStore.getState().loadHistory("s1", [makeCostMessage("m1", 5)]);
		const { rerender } = render(<ContextView />);
		expect((await screen.findByTestId("v2-budget-guardrail")).dataset.level).toBe("normal");

		act(() => {
			useTranscriptStore.getState().loadHistory("s1", [makeCostMessage("m1", 18)]);
		});
		rerender(<ContextView />);
		expect(screen.getByTestId("v2-budget-guardrail").dataset.level).toBe("warn");

		act(() => {
			useTranscriptStore.getState().loadHistory("s1", [makeCostMessage("m1", 52)]);
		});
		rerender(<ContextView />);
		expect(screen.getByTestId("v2-budget-guardrail").dataset.level).toBe("paused");
	});

	it("refreshes only on the seven context events", async () => {
		render(<ContextView />);
		await screen.findByText("系统提示词");
		expect(stub.pi.getContextBreakdown).toHaveBeenCalledTimes(1);
		for (const type of [
			"message_update",
			"message_start",
			"tool_execution_update",
			"agent_start",
			"turn_start",
		])
			emit(stub.pi, type);
		emit(stub.pi, "message_end", "other-session");
		expect(stub.pi.getContextBreakdown).toHaveBeenCalledTimes(1);
		for (const type of CONTEXT_REFRESH_EVENTS) emit(stub.pi, type);
		expect(stub.pi.getContextBreakdown).toHaveBeenCalledTimes(1 + CONTEXT_REFRESH_EVENTS.size);
		expect([...CONTEXT_REFRESH_EVENTS].sort()).toEqual(
			[
				"agent_settled",
				"auto_compaction_end",
				"compaction_end",
				"message_end",
				"session_info_changed",
				"tool_execution_end",
				"turn_end",
			].sort(),
		);
	});
});

describe("V2 context page: segment text & memory module disclosure (T734 / T828)", () => {
	const stub = stubPi();
	it("fetches a segment's text only when it is expanded", async () => {
		render(<ContextView />);
		fireEvent.click(await screen.findByRole("button", { name: /说明文件/ }));
		expect(stub.pi.getContextSegment).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: /AGENTS\.md.*2\.1k/ }));
		expect((await screen.findByTestId("v2-ctx-text")).textContent).toContain("api_key=[redacted]");
		expect(stub.pi.getContextSegment).toHaveBeenCalledWith("s1", "sys:project_context//work/proj/AGENTS.md");
	});

	it("shows a note instead of memory text when the host withholds it inside the standalone memory module", async () => {
		render(<ContextView />);
		const memCard = await screen.findByTestId("v2-ctx-memory-module");
		const memory = within(memCard);
		fireEvent.click(memory.getByRole("button", { name: "展开记忆模块" }));
		const segBtns = within(screen.getByTestId("v2-ctx-memory-body")).getAllByRole("button");
		fireEvent.click(segBtns[0] as HTMLElement);
		expect(await memory.findByText("项目未受信任，记忆原文不显示")).toBeTruthy();
	});

	it("shows disk memory preview when no segments were injected, and empty hint when both are empty", async () => {
		const base = contextBreakdownFixture();
		stub.pi.getContextBreakdown.mockResolvedValue({
			...base,
			categories: base.categories.filter((c) => c.id !== "memory"),
		});
		const { unmount } = render(<ContextView />);
		const memCard = await screen.findByTestId("v2-ctx-memory-module");
		expect(await screen.findByText("全局 1 条 · 项目 1 条")).toBeTruthy();
		fireEvent.click(within(memCard).getByRole("button", { name: "展开记忆模块" }));
		expect(screen.getByTestId("v2-ctx-memory-preview").textContent).toContain(
			"差异表达统一使用 DESeq2（padj < 0.05）",
		);
		unmount();

		stub.pi.memoryEntries.mockResolvedValue({ projectAvailable: true, project: [], global: [] });
		render(<ContextView />);
		const emptyCard = await screen.findByTestId("v2-ctx-memory-module");
		fireEvent.click(within(emptyCard).getByRole("button", { name: "展开记忆模块" }));
		expect(await within(emptyCard).findByText(/尚未写入长期记忆/)).toBeTruthy();
	});

	it("shows when a large original segment was truncated", async () => {
		stub.pi.getContextSegment.mockResolvedValue({
			text: "前 50000 个字符",
			images: [],
			withheld: false,
			truncated: true,
		});
		render(<ContextView />);
		fireEvent.click(await screen.findByRole("button", { name: /说明文件/ }));
		fireEvent.click(screen.getByRole("button", { name: /AGENTS\.md.*2\.1k/ }));
		expect(await screen.findByText("内容较长，仅显示前一部分")).toBeTruthy();
	});
});

describe("context page model", () => {
	const t = (key: string, vars?: Record<string, string | number>) => translate("zh", key as never, vars);
	it("formats tokens and names segments", () => {
		expect(formatTokens(950)).toBe("950");
		expect(formatTokens(12_345)).toBe("12.3k");
		expect(formatTokens(145_196)).toBe("145k");
		expect(segmentLabel({ id: "m", kind: "memory", label: "", tokens: 1 }, t)).toBe(
			"项目未受信任，记忆原文不显示",
		);
		expect(segmentLabel({ id: "s", kind: "section", label: "rules", tokens: 1 }, t)).toBe("工作规则");
		expect(segmentLabel({ id: "s", kind: "section", label: "drone_custom", tokens: 1 }, t)).toBe(
			"drone_custom",
		);
		expect(segmentLabel({ id: "f", kind: "file", label: "/w/p/AGENTS.md", tokens: 1 }, t)).toBe(
			"p/AGENTS.md",
		);
		expect(segmentLabel({ id: "u", kind: "user", label: "", tokens: 1, images: 2 }, t)).toBe("2 张图片");
		expect(segmentLabel({ id: "u", kind: "user", label: "看图", tokens: 1, images: 1 }, t)).toBe(
			"看图 · 1 张图片",
		);
		expect(segmentLabel({ id: "a", kind: "assistant", label: "", tokens: 1 }, t)).toBe("（没有文字）");
	});
});
