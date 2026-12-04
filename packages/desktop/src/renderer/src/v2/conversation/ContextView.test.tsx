// @vitest-environment jsdom

import type { SessionEventEnvelope } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTEXT_REFRESH_EVENTS } from "../../hooks/use-context-usage";
import { translate, useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { ContextView } from "./ContextView";
import { formatTokens, segmentLabel } from "./context-model";
import { contextBreakdownFixture } from "./fixtures/context-breakdown";

vi.stubGlobal("React", React);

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
		useSessionsStore.setState({ activeSessionId: "s1" });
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

describe("V2 context page (T734)", () => {
	const stub = stubPi();
	it("shows the total meter and renders memory inline with other categories using its distinct accent tone", async () => {
		const { container } = render(<ContextView />);
		expect(await screen.findByText("已用 38.4k / 200k")).toBeTruthy();
		expect(screen.getByText("分项为估算，已按真实用量校准")).toBeTruthy();
		expect(screen.queryByTestId("v2-ctx-memory")).toBeNull();
		const list = screen.getByTestId("v2-ctx-list");
		const rows = within(list)
			.getAllByRole("listitem")
			.map((li) => li.dataset.category);
		expect(rows).toEqual([
			"system",
			"instructions",
			"memory",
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
		const memoryRow = list.querySelector<HTMLLIElement>('li[data-category="memory"]');
		expect(memoryRow?.querySelector(".v2-ctx-swatch.tone-memory")).toBeTruthy();
		expect(container.querySelector(".v2-ctx-bar > span.tone-memory")).toBeTruthy();
		expect(screen.getByText("工具调用与输出")).toBeTruthy();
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

describe("V2 context page: segment text on demand (T734)", () => {
	const stub = stubPi();
	it("fetches a segment's text only when it is expanded", async () => {
		render(<ContextView />);
		fireEvent.click(await screen.findByRole("button", { name: /说明文件/ }));
		expect(stub.pi.getContextSegment).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: /AGENTS\.md.*2\.1k/ }));
		expect((await screen.findByTestId("v2-ctx-text")).textContent).toContain("api_key=[redacted]");
		expect(stub.pi.getContextSegment).toHaveBeenCalledWith("s1", "sys:project_context//work/proj/AGENTS.md");
	});

	it("shows a note instead of memory text when the host withholds it", async () => {
		render(<ContextView />);
		const memoryRow = (await screen.findByText("记忆注入")).closest("li") as HTMLElement;
		const memory = within(memoryRow);
		fireEvent.click(memory.getByRole("button", { name: /记忆注入/ }));
		fireEvent.click(memory.getAllByRole("button", { name: /记忆/ })[1] as HTMLElement);
		expect(await memory.findByText("项目未受信任，记忆原文不显示")).toBeTruthy();
	});

	it("omits the memory row when breakdown has no memory category", async () => {
		const base = contextBreakdownFixture();
		stub.pi.getContextBreakdown.mockResolvedValue({
			...base,
			categories: base.categories.filter((c) => c.id !== "memory"),
		});
		render(<ContextView />);
		expect(await screen.findByText("系统提示词")).toBeTruthy();
		expect(screen.queryByTestId("v2-ctx-memory")).toBeNull();
		const rows = within(screen.getByTestId("v2-ctx-list"))
			.getAllByRole("listitem")
			.map((li) => li.dataset.category);
		expect(rows).not.toContain("memory");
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
