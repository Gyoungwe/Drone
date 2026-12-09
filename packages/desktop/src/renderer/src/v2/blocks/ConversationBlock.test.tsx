// @vitest-environment jsdom
import { emptyTranscript } from "@drone/shared";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { ConversationBlock } from "./ConversationBlock";

vi.mock("../../components/chat/MessageList", () => ({
	MessageList: () => <div data-testid="mock-message-list" />,
}));
vi.mock("./ResearchComposer", () => ({
	ResearchComposer: () => <div data-testid="mock-composer" />,
}));
vi.mock("../conversation/SidePane", () => ({
	PreviewPaneHeader: () => null,
	SidePaneContent: () => null,
}));

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useBotsStore.setState({ loaded: true, rows: [] });
	useSessionsStore.setState({
		cwd: "/proj",
		activeSessionId: "s1",
		sessions: [{ sessionId: "s1", cwd: "/proj", name: "Test", active: true, messageCount: 0, createdAt: 0 }],
		currentModel: null,
	});
	useTranscriptStore.setState({ bySession: {} });
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("ConversationBlock T902 running state & pre-first-token hint", () => {
	it("shows running state and preparing hint when run is null and agentActive is true without output yet", () => {
		useTranscriptStore.setState({
			bySession: {
				s1: {
					...emptyTranscript(),
					pendingPermissions: [],
					agentActive: true,
					phase: "streaming",
					messages: [{ kind: "user", id: "opt-user-1", text: "你好", images: [], timestamp: 1 }],
				},
			},
		});

		render(<ConversationBlock />);
		expect(screen.getByText("正在执行")).toBeTruthy();
		expect(screen.getByTestId("v2-preparing-hint").textContent).toContain("正在准备上下文并连接模型…");
	});

	it("hides preparing hint once real assistant thinking or text starts streaming", () => {
		useTranscriptStore.setState({
			bySession: {
				s1: {
					...emptyTranscript(),
					pendingPermissions: [],
					agentActive: true,
					phase: "streaming",
					messages: [{ kind: "user", id: "u1", text: "你好", images: [], timestamp: 1 }],
					streaming: {
						id: "a1",
						text: "你好！",
						thinking: "",
						tools: [],
						activity: [],
						subagentRuns: [],
						subagentByToolCallId: {},
						activeToolIndex: 0,
						toolByContentIndex: {},
						pendingImages: [],
						textBlockIndex: 0,
					},
				},
			},
		});

		render(<ConversationBlock />);
		expect(screen.getByText("正在执行")).toBeTruthy();
		expect(screen.queryByTestId("v2-preparing-hint")).toBeNull();
	});

	it("shows running state and preparing hint on follow-up turns before turn output arrives even when previous turn finished", () => {
		useTranscriptStore.setState({
			bySession: {
				s1: {
					...emptyTranscript(),
					pendingPermissions: [],
					agentActive: true,
					phase: "streaming",
					messages: [
						{ kind: "user", id: "u1", text: "第一轮", images: [], timestamp: 1 },
						{
							kind: "assistant",
							id: "a1",
							text: "第一轮答复",
							thinking: "第一轮思考",
							tools: [],
							timestamp: 2,
						},
						{ kind: "user", id: "opt-user-2", text: "第二轮", images: [], timestamp: 3 },
					],
				},
			},
		});

		render(<ConversationBlock />);
		expect(screen.getByText("正在执行")).toBeTruthy();
		expect(screen.getByTestId("v2-preparing-hint").textContent).toContain("正在准备上下文并连接模型…");
	});
});
