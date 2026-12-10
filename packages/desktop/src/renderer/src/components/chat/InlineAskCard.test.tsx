// @vitest-environment jsdom
import type { AskRequest } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InlineAskCard } from "./InlineAskCard";

function makeRequest(overrides?: Partial<AskRequest>): AskRequest {
	return {
		id: "ask-1",
		sessionId: "s-1",
		toolCallId: "tc-1",
		title: "Choose approach",
		questions: [
			{
				id: "q-1",
				type: "single",
				label: "Mode",
				prompt: "Pick a mode",
				required: true,
				options: [
					{ value: "fast", label: "Fast mode", description: "Short description" },
					{
						value: "thorough",
						label: "Very long option label that overflows container",
						description: "Very long description that overflows container width",
					},
				],
			},
		],
		...overrides,
	};
}

describe("InlineAskCard — A3 height cap, overflow tooltip, and Enter focus safety", () => {
	afterEach(() => cleanup());

	it("applies 60vh max height with independently scrollable body", () => {
		render(
			<InlineAskCard
				request={makeRequest()}
				receivedAt={Date.now()}
				onRespond={vi.fn(async () => undefined)}
			/>,
		);
		const card = screen.getByTestId("inline-ask");
		expect(card.className).toContain("max-h-[60vh]");
		expect(card.className).toContain("flex-col");
		const scrollBody = card.querySelector(".overflow-y-auto");
		expect(scrollBody).toBeTruthy();
	});

	it("shows title tooltip only when option label or description actually overflows", () => {
		render(
			<InlineAskCard
				request={makeRequest()}
				receivedAt={Date.now()}
				onRespond={vi.fn(async () => undefined)}
			/>,
		);
		const shortLabel = screen.getByText("Fast mode");
		Object.defineProperty(shortLabel, "scrollWidth", { value: 80, configurable: true });
		Object.defineProperty(shortLabel, "clientWidth", { value: 120, configurable: true });
		const shortButton = shortLabel.closest("button");
		expect(shortButton).toBeTruthy();
		if (shortButton) fireEvent.mouseEnter(shortButton);
		expect(shortLabel.getAttribute("title")).toBeNull();

		const longLabel = screen.getByText("Very long option label that overflows container");
		Object.defineProperty(longLabel, "scrollWidth", { value: 320, configurable: true });
		Object.defineProperty(longLabel, "clientWidth", { value: 120, configurable: true });

		const longDesc = screen.getByText("Very long description that overflows container width");
		Object.defineProperty(longDesc, "scrollWidth", { value: 300, configurable: true });
		Object.defineProperty(longDesc, "clientWidth", { value: 100, configurable: true });
		const longButton = longLabel.closest("button");
		expect(longButton).toBeTruthy();
		if (longButton) fireEvent.mouseEnter(longButton);
		expect(longLabel.getAttribute("title")).toBe("Very long option label that overflows container");
		expect(longDesc.getAttribute("title")).toBe("Very long description that overflows container width");
	});

	it("does not hijack Enter when focus is on an option button, but still submits on Enter in input", async () => {
		const onRespond = vi.fn(async () => undefined);
		render(<InlineAskCard request={makeRequest()} receivedAt={Date.now()} onRespond={onRespond} />);

		const optionBtn = screen.getByText("Fast mode").closest("button");
		expect(optionBtn).toBeTruthy();
		if (optionBtn) {
			optionBtn.focus();
			fireEvent.keyDown(optionBtn, { key: "Enter" });
		}
		expect(onRespond).not.toHaveBeenCalled();

		const input = screen.getByRole("textbox");
		fireEvent.change(input, { target: { value: "custom reply" } });
		fireEvent.keyDown(input, { key: "Enter" });
		await waitFor(() => expect(onRespond).toHaveBeenCalledTimes(1));
	});
});

describe("InlineAskCard child bot origin", () => {
	afterEach(() => cleanup());

	it("shows structured child bot and task context on the ask card", () => {
		render(
			<InlineAskCard
				request={makeRequest({
					title: "[analysis] Choose approach",
					source: { botName: "analysis", taskSummary: "Inspect the remote workflow logs" },
				})}
				receivedAt={Date.now()}
				onRespond={vi.fn(async () => undefined)}
			/>,
		);
		expect(screen.getByText("From analysis · task: Inspect the remote workflow logs")).toBeTruthy();
	});
});
