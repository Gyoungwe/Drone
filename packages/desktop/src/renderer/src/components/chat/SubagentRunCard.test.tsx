// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import type { SubagentRunUi } from "../../stores/transcript";
import { SubagentRunCard } from "./SubagentRunCard";

vi.stubGlobal("React", React);

vi.hoisted(() => {
	if (typeof window !== "undefined" && typeof window.matchMedia !== "function") {
		Object.defineProperty(window, "matchMedia", {
			writable: true,
			value: vi.fn().mockImplementation((query: string) => ({
				matches: false,
				media: query,
				onchange: null,
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
				dispatchEvent: vi.fn(),
			})),
		});
	}
});

const piMock = vi.hoisted(() => ({
	steerSubagent: vi.fn<(sessionId: string, text: string, mode: string) => Promise<void>>(),
	replySubagentSupervisor: vi.fn<(sessionId: string, requestId: string, text: string) => Promise<void>>(),
}));

vi.mock("../../api", () => ({
	getPi: () => piMock,
}));

const RUNNING_WITH_REQUEST: SubagentRunUi = {
	key: "run-1",
	agent: "analysis",
	task: "Analyze expression matrix",
	status: "running",
	sessionId: "sub-session-1",
	supervisorRequest: {
		id: "req-1",
		reason: "need_decision",
		message: "Proceed with FDR < 0.05?",
		expectsReply: true,
	},
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	piMock.steerSubagent.mockReset().mockResolvedValue(undefined);
	piMock.replySubagentSupervisor.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
	cleanup();
});

describe("SubagentRunCard IME Enter guards", () => {
	it("does not submit reply or guide on Enter during IME composition, and submits on normal Enter", async () => {
		render(<SubagentRunCard runs={[RUNNING_WITH_REQUEST]} />);

		const inputs = screen.getAllByRole("textbox") as HTMLInputElement[];
		expect(inputs).toHaveLength(2);
		const [replyInput, guideInput] = inputs;
		if (!replyInput || !guideInput) throw new Error("expected reply and guide inputs");

		// 1. Reply input: isComposing: true & keyCode: 229 must NOT submit
		fireEvent.change(replyInput, { target: { value: "同意继续" } });
		fireEvent.keyDown(replyInput, { key: "Enter", isComposing: true });
		fireEvent.keyDown(replyInput, { key: "Enter", keyCode: 229 });
		expect(piMock.replySubagentSupervisor).not.toHaveBeenCalled();

		// Non-composing Enter submits reply
		fireEvent.keyDown(replyInput, { key: "Enter", isComposing: false, keyCode: 13 });
		await waitFor(() =>
			expect(piMock.replySubagentSupervisor).toHaveBeenCalledWith("sub-session-1", "req-1", "同意继续"),
		);

		// 2. Guide input: isComposing: true & keyCode: 229 must NOT submit
		fireEvent.change(guideInput, { target: { value: "先看前十个基因" } });
		fireEvent.keyDown(guideInput, { key: "Enter", isComposing: true });
		fireEvent.keyDown(guideInput, { key: "Enter", keyCode: 229 });
		expect(piMock.steerSubagent).not.toHaveBeenCalled();

		// Non-composing Enter submits guide
		fireEvent.keyDown(guideInput, { key: "Enter", isComposing: false, keyCode: 13 });
		await waitFor(() =>
			expect(piMock.steerSubagent).toHaveBeenCalledWith("sub-session-1", "先看前十个基因", "steer"),
		);
	});
});
