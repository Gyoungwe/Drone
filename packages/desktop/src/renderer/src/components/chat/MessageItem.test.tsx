import type { ChatRow } from "@drone/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { UIMessage } from "../../stores/transcript";
import { MessageItem } from "./MessageItem";
import { renderChatRow } from "./message-row-renderer";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../../plugins/Slot", () => ({
	Slot: ({ props, fallback: Fallback }: any) => <Fallback {...props} />,
}));
vi.mock("../../plugins/slots", () => ({ UI_SLOTS: {} }));
vi.mock("./AssistantMessage", () => ({
	AssistantMessage: ({ showHeader = true }: { showHeader?: boolean }) => (
		<div data-testid="assistant-message" data-show-header={String(showHeader)} />
	),
}));
vi.mock("../../v2/conversation/SubagentRunPreview", () => ({
	SubagentRunsStrip: ({ runs }: { runs: readonly { agent: string; status: string }[] }) => (
		<div data-testid="v2-process-subagents">{runs.map((r) => `${r.agent}:${r.status}`).join(",")}</div>
	),
}));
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

it("forwards showHeader=false to AssistantMessage for continuation segments", () => {
	const message: UIMessage = {
		kind: "assistant",
		id: "reply-2",
		timestamp: 2,
		text: "Continuation",
		thinking: "",
		tools: [],
	};
	const html = renderToStaticMarkup(createElement(MessageItem, { message, showHeader: false }));
	expect(html).toContain('data-show-header="false"');
});

it("renders SubagentRunsStrip for standalone subagent messages and streamingSubagents rows", () => {
	const subagentMessage: UIMessage = {
		kind: "subagent",
		id: "sub-1",
		timestamp: 10,
		runs: [{ key: "r1", agent: "review", from: "main", to: "review", task: "复核", status: "done" }],
	};
	const staticHtml = renderToStaticMarkup(createElement(MessageItem, { message: subagentMessage }));
	expect(staticHtml).toContain('data-testid="v2-process-subagents"');
	expect(staticHtml).toContain("review:done");

	const streamingRow: ChatRow = {
		kind: "streamingSubagents",
		key: "streaming-subagents",
		runs: [{ key: "r2", agent: "coder", from: "main", to: "coder", task: "实现", status: "running" }],
	};
	const streamingHtml = renderToStaticMarkup(
		createElement(
			"div",
			null,
			renderChatRow(streamingRow, {
				activeSessionId: "s1",
				showCopyAction: true,
				showForkAction: true,
				turnUsages: [],
				turnInspectors: [],
				turnTimings: [],
				turnTimingByMessageId: new Map(),
				turnMetaByIndex: { artifactCounts: new Map(), replies: new Map(), forkTargets: new Map() },
				renderDeliveries: () => null,
				renderTurnFooter: () => null,
			}),
		),
	);
	expect(streamingHtml).toContain('data-testid="v2-process-subagents"');
	expect(streamingHtml).toContain("coder:running");
});
