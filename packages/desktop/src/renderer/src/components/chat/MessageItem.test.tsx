import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { UIMessage } from "../../stores/transcript";
import { MessageItem } from "./MessageItem";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../../plugins/Slot", () => ({
	Slot: ({ props, fallback: Fallback }: any) => <Fallback {...props} />,
}));
vi.mock("../../plugins/slots", () => ({ UI_SLOTS: {} }));
vi.mock("./AssistantMessage", () => ({ AssistantMessage: () => <div data-testid="assistant-message" /> }));
vi.mock("./ErrorNote", () => ({ ErrorNote: () => null }));
vi.mock("./ImagePreview", () => ({ ImagePreviewOverlay: () => null, imageSrc: () => "" }));
vi.mock("./message-actions", () => ({
	CopyButton: () => <button type="button" data-testid="copy-action" />,
	ForkButton: () => <button type="button" data-testid="fork-action" />,
}));
vi.mock("./SystemMessage", () => ({ SystemMessage: () => null }));
vi.mock("./UserMessage", () => ({ UserMessage: () => null }));

it("keeps route metadata out of chat when the turn has no user-facing text", () => {
	const message = {
		kind: "assistant",
		id: "route-only",
		text: "",
		thinking: "",
		tools: [],
		route: { utterance: "检查当前任务", intake: "status" },
	} as unknown as UIMessage;
	expect(renderToStaticMarkup(createElement(MessageItem, { message }))).toBe("");
});

it("does not leave an empty host-status placeholder without a UI contribution", () => {
	const message: UIMessage = {
		kind: "assistant",
		id: "host",
		timestamp: 1,
		text: "",
		thinking: "",
		tools: [],
		hostStatus: true,
	};
	expect(renderToStaticMarkup(createElement(MessageItem, { message }))).toBe("");
	expect(
		renderToStaticMarkup(
			createElement(MessageItem, { message: { ...message, text: "Ordinary status body" } }),
		),
	).toContain('data-testid="assistant-message"');
});

it("omits CopyButton while keeping ForkButton when showCopyAction is false", () => {
	const message: UIMessage = {
		kind: "assistant",
		id: "reply-1",
		timestamp: 1,
		text: "Final answer",
		thinking: "",
		tools: [],
	};
	const withCopy = renderToStaticMarkup(createElement(MessageItem, { message }));
	expect(withCopy).toContain('data-testid="copy-action"');
	expect(withCopy).toContain('data-testid="fork-action"');

	const withoutCopy = renderToStaticMarkup(createElement(MessageItem, { message, showCopyAction: false }));
	expect(withoutCopy).not.toContain('data-testid="copy-action"');
	expect(withoutCopy).toContain('data-testid="fork-action"');
});
