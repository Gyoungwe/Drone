// @vitest-environment jsdom
import type { HandoffCandidate, HandoffRecord } from "@drone/shared";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { handoffAsksUser } from "../../stores/handoff-attention";
import { useSessionsStore } from "../../stores/sessions";
import { handoff, report } from "./fixtures/handoff-fixtures";
import { HandoffCandidates } from "./HandoffCandidates";

vi.stubGlobal("React", React);

// T676: the brief card shows a bot's candidates read-only with an "Adopt" button. The button only asks
// the main session (it writes nothing); a record that cannot be verified offers no button.

const receipt = { kind: "receipt" as const, label: "阅读回执 r1", id: "r1" };
const NOTE: HandoffCandidate = {
	kind: "research-note",
	title: "批次校正方法",
	body: "比较了三种方法。",
	sources: [receipt],
};
const ITEM: HandoffCandidate = {
	kind: "zotero-item",
	title: "Smith 2024",
	body: "doi:10.1/x",
	sources: [receipt],
};

function withCandidates(overrides: Partial<HandoffRecord> = {}): HandoffRecord {
	return handoff("h-cand", {
		parentSessionId: "main-1",
		signatureValid: true,
		report: report("pass", { candidates: [NOTE, ITEM] }),
		...overrides,
	});
}

const prompt = vi.fn(async () => undefined);

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	prompt.mockClear();
	Object.defineProperty(window, "pi", { configurable: true, value: { prompt } });
	useSessionsStore.setState({
		sessions: [{ sessionId: "main-1" }, { sessionId: "other" }],
		activeSessionId: "other",
	} as never);
});
afterEach(cleanup);

describe("HandoffCandidates", () => {
	it("lists each candidate with its kind, status and sources, and asks the dispatching session to adopt", async () => {
		const submittedAt = withCandidates().report?.submittedAt ?? 0;
		const record = withCandidates({ adoptions: [{ index: 1, decision: "declined", submittedAt, at: 2 }] });
		const view = render(<HandoffCandidates record={record} />);
		const items = view.getAllByTestId("handoff-candidate");
		expect(items).toHaveLength(2);
		expect(items[0]?.textContent).toContain("研究笔记");
		expect(items[0]?.textContent).toContain("等你定");
		expect(items[0]?.textContent).toContain("阅读回执 r1");
		expect(items[1]?.textContent).toContain("没采纳");
		expect(within(items[1] as HTMLElement).queryByRole("button")).toBeNull();
		fireEvent.click(within(items[0] as HTMLElement).getByRole("button", { name: "采纳" }));
		await waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
		expect(prompt).toHaveBeenCalledWith(
			"main-1",
			expect.stringContaining("Adopt candidate #1 of handoff h-cand"),
		);
		await waitFor(() => expect(items[0]?.textContent).toContain("已发给主会话"));
		expect(handoffAsksUser(record)).toBe(true);
	});

	it.each([
		["false", false],
		["undefined", undefined],
	])(
		"offers no adopt button unless the signature is valid (%s), and does not wait for the user",
		(_l, valid) => {
			const record = withCandidates({ signatureValid: valid });
			const view = render(<HandoffCandidates record={record} />);
			expect(view.container.textContent).toContain("无法核对");
			expect(view.queryAllByRole("button")).toEqual([]);
			expect(handoffAsksUser(record)).toBe(false);
		},
	);

	it("never sends to the current session when the dispatching one is not open", () => {
		useSessionsStore.setState({ sessions: [{ sessionId: "other" }], activeSessionId: "other" } as never);
		const view = render(<HandoffCandidates record={withCandidates()} />);
		const button = within(view.getAllByTestId("handoff-candidate")[0] as HTMLElement).getByRole("button", {
			name: "采纳",
		});
		expect(button).toHaveProperty("disabled", true);
		fireEvent.click(button);
		expect(prompt).not.toHaveBeenCalled();
		expect(view.container.textContent).toContain("先打开派这件活的那个对话");
	});

	it("work without a dispatching session (background work) sends nowhere and says where to adopt", () => {
		const record = withCandidates({ parentSessionId: undefined });
		const view = render(<HandoffCandidates record={record} />);
		for (const button of view.getAllByRole("button", { name: "采纳" }))
			expect(button).toHaveProperty("disabled", true);
		expect(prompt).not.toHaveBeenCalled();
		expect(view.container.textContent).toContain("这是后台工作交回的");
	});

	it("renders nothing for a report without candidates", () => {
		const view = render(<HandoffCandidates record={handoff("h-plain", { report: report("pass") })} />);
		expect(view.container.textContent).toBe("");
	});
});
