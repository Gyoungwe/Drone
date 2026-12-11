// @vitest-environment jsdom
import { emptyTranscript, type SessionMeta } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initI18n, useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSubagentSessionsStore } from "../../stores/subagent-sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { SubagentSessionView } from "./SubagentSessionView";

const mockPi = {
	openSubagentSession: vi.fn<(id: string) => Promise<SessionMeta>>(),
	sendSubagentMessage: vi.fn(),
	stopSubagentSession: vi.fn(),
	getSessionMessages: vi.fn(),
	getPendingQueue: vi.fn(),
	getFollowUpMessages: vi.fn(),
	queueAction: vi.fn(),
	ensureProjectTrust: vi.fn(),
	saveTabs: vi.fn(),
};

vi.mock("../../api", () => ({
	getPi: () => mockPi,
}));

vi.mock("../../components/chat/MessageList", () => ({
	MessageList: ({
		sessionId,
		showRecallAction,
		showSelectionToolbar,
	}: {
		sessionId?: string | null;
		showRecallAction?: boolean;
		showSelectionToolbar?: boolean;
	}) => (
		<div
			data-testid="mock-child-message-list"
			data-session-id={sessionId ?? ""}
			data-show-recall={String(showRecallAction)}
			data-show-selection-toolbar={String(showSelectionToolbar)}
		/>
	),
}));

const LIVE_META: SessionMeta = {
	sessionId: "child-live",
	sessionKind: "subagent",
	parentSessionId: "parent-1",
	botName: "reviewer",
	runId: "run-live",
	cwd: "/repo/demo",
	active: true,
	readOnly: false,
	messageCount: 1,
	createdAt: 2000,
};

function seedLiveChildView() {
	useSubagentSessionsStore.setState({
		sessionMetaById: { "child-live": { ...LIVE_META } },
		activeView: {
			parentSessionId: "parent-1",
			childSessionId: "child-live",
			runId: "run-live",
			botName: "reviewer",
			run: {
				key: "run-live",
				runId: "run-live",
				agent: "reviewer",
				childSessionId: "child-live",
				parentSessionId: "parent-1",
				lifecycleState: "running",
				resumable: true,
				status: "running",
				stepCount: 4,
			},
		},
	});
	useTranscriptStore.setState({
		bySession: {
			"child-live": { ...emptyTranscript(), pendingPermissions: [], agentActive: true, pendingMessages: [] },
		},
	});
	const active = useSubagentSessionsStore.getState().activeView;
	if (!active) throw new Error("expected activeView");
	return active;
}

beforeEach(async () => {
	await initI18n();
	useI18nStore.setState({ language: "zh" });
	mockPi.openSubagentSession.mockReset();
	mockPi.sendSubagentMessage.mockReset();
	mockPi.stopSubagentSession.mockReset();
	mockPi.getSessionMessages.mockReset().mockResolvedValue([]);
	mockPi.getPendingQueue.mockReset().mockResolvedValue([]);
	mockPi.getFollowUpMessages.mockReset().mockResolvedValue([]);
	mockPi.queueAction.mockReset().mockResolvedValue({ ok: true, pending: [] });
	mockPi.ensureProjectTrust.mockReset().mockResolvedValue(true);
	mockPi.saveTabs.mockReset().mockResolvedValue(undefined);
	useSessionsStore.setState({
		cwd: "/repo/demo",
		activeSessionId: "parent-1",
		sessions: [
			{
				sessionId: "parent-1",
				cwd: "/repo/demo",
				name: "Parent Task",
				active: true,
				messageCount: 2,
				createdAt: 1000,
			},
		],
	});
	useSubagentSessionsStore.setState({
		lifecycleByParent: {},
		activeView: null,
		sessionMetaById: {},
		loadingChildId: null,
		loadError: null,
		openSeq: 0,
	});
	useTranscriptStore.setState({ bySession: {} });
	useUiStore.setState({ resourcePreview: null });
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

it("guards openChildView against A->B->A races and clears parent resource preview", async () => {
	let rejectFirst!: (err: Error) => void;
	const firstOpen = new Promise<SessionMeta>((_, reject) => {
		rejectFirst = reject;
	});
	mockPi.openSubagentSession
		.mockReturnValueOnce(firstOpen)
		.mockResolvedValueOnce({ ...LIVE_META, sessionId: "child-b" })
		.mockResolvedValueOnce({ ...LIVE_META, sessionId: "child-a" });
	useUiStore.setState({ resourcePreview: { href: "parent.md", label: "parent.md" } });

	const store = useSubagentSessionsStore.getState();
	const p1 = store.openChildView({ parentSessionId: "parent-1", childSessionId: "child-a", botName: "a" });
	expect(useUiStore.getState().resourcePreview).toBeNull();
	await store.openChildView({ parentSessionId: "parent-1", childSessionId: "child-b", botName: "b" });
	await store.openChildView({ parentSessionId: "parent-1", childSessionId: "child-a", botName: "a" });

	rejectFirst(new Error("stale timeout"));
	await p1;
	expect(useSubagentSessionsStore.getState().loadError).toBeNull();
	expect(useSubagentSessionsStore.getState().activeView?.childSessionId).toBe("child-a");
});

it("closes child view on same-parent switch, new draft, and clearParent, and locks read-only after stop", async () => {
	mockPi.stopSubagentSession.mockResolvedValue(undefined);
	seedLiveChildView();
	useSessionsStore.getState().switchSession("parent-1");
	expect(useSubagentSessionsStore.getState().activeView).toBeNull();

	seedLiveChildView();
	useSessionsStore.getState().createDraftSession("/repo/demo");
	expect(useSubagentSessionsStore.getState().activeView).toBeNull();

	const active = seedLiveChildView();
	render(<SubagentSessionView active={active} parentTitle="Parent Task" />);
	expect(screen.getByTestId("mock-child-message-list").getAttribute("data-show-recall")).toBe("false");
	expect(screen.getByTestId("mock-child-message-list").getAttribute("data-show-selection-toolbar")).toBe(
		"false",
	);
	fireEvent.click(screen.getByTestId("subagent-stop-button"));
	await waitFor(() =>
		expect(useSubagentSessionsStore.getState().sessionMetaById["child-live"]?.readOnly).toBe(true),
	);
	useSubagentSessionsStore.getState().clearParent("parent-1");
	expect(useSubagentSessionsStore.getState().sessionMetaById["child-live"]).toBeUndefined();
});

it("caps combined steer+followUp queue at 3, preserves draft on send error, and supports queue takeBack", async () => {
	mockPi.sendSubagentMessage.mockRejectedValueOnce(new Error("network blip"));
	mockPi.queueAction.mockResolvedValueOnce({ ok: true, takenBackText: "queued note", pending: [] });
	const active = seedLiveChildView();
	useTranscriptStore.setState({
		bySession: {
			"child-live": {
				...emptyTranscript(),
				pendingPermissions: [],
				agentActive: true,
				pendingMessages: [
					{ id: "s1", kind: "steer", text: "steer 1", createdAt: 1, pendingOrder: 1 },
					{ id: "q2", kind: "followUp", text: "queued note", createdAt: 2, pendingOrder: 2 },
					{ id: "q3", kind: "followUp", text: "queued 3", createdAt: 3, pendingOrder: 3 },
				],
			},
		},
	});
	const { rerender } = render(<SubagentSessionView active={active} parentTitle="Parent Task" />);
	expect(screen.getByTestId("subagent-queue-counter").textContent).toContain("3/3");
	expect(screen.getByTestId("subagent-queue-full-banner")).toBeTruthy();
	expect((screen.getByTestId("subagent-composer-submit") as HTMLButtonElement).disabled).toBe(true);
	expect(screen.getByTestId("pending-queue-stack")).toBeTruthy();

	fireEvent.click(screen.getByTestId("pending-queue-takeback"));
	await waitFor(() =>
		expect(mockPi.queueAction).toHaveBeenCalledWith({
			sessionId: "child-live",
			itemId: "s1",
			action: "takeBack",
		}),
	);
	await waitFor(() =>
		expect((screen.getByTestId("subagent-composer-input") as HTMLTextAreaElement).value).toBe("queued note"),
	);

	act(() => {
		useTranscriptStore.setState({
			bySession: {
				"child-live": {
					...emptyTranscript(),
					pendingPermissions: [],
					agentActive: true,
					pendingMessages: [],
				},
			},
		});
	});
	rerender(<SubagentSessionView active={active} parentTitle="Parent Task" />);
	fireEvent.click(screen.getByTestId("subagent-composer-submit"));
	await waitFor(() =>
		expect(screen.getByTestId("subagent-send-error").textContent).toContain("network blip"),
	);
	expect((screen.getByTestId("subagent-composer-input") as HTMLTextAreaElement).value).toBe("queued note");
});

it("does not wipe live streams during hydration and shows blocked supervisorRequest fallback", async () => {
	let resolveMsgs!: (msgs: unknown[]) => void;
	mockPi.openSubagentSession.mockResolvedValueOnce({ ...LIVE_META, sessionId: "child-stream" });
	mockPi.getSessionMessages.mockReturnValueOnce(
		new Promise((resolve) => {
			resolveMsgs = resolve;
		}),
	);
	const opening = useSubagentSessionsStore.getState().openChildView({
		parentSessionId: "parent-1",
		childSessionId: "child-stream",
		botName: "analysis",
		run: {
			key: "r-blocked",
			agent: "analysis",
			lifecycleState: "blocked",
			status: "running",
			resumable: true,
			supervisorRequest: {
				id: "req-1",
				reason: "need_decision",
				message: "Approve drop?",
				expectsReply: true,
			},
		},
	});
	await waitFor(() => expect(mockPi.getSessionMessages).toHaveBeenCalledWith("child-stream"));
	useTranscriptStore.setState({
		bySession: {
			"child-stream": {
				...emptyTranscript(),
				pendingPermissions: [],
				streaming: {
					id: "stream-1",
					text: "live delta",
					thinking: "",
					tools: [],
					pendingImages: [],
					activeToolIndex: -1,
					toolByContentIndex: {},
					textBlockIndex: null,
					activity: [],
					subagentRuns: [],
					subagentByToolCallId: {},
				},
			},
		},
	});
	resolveMsgs([]);
	await opening;
	expect(useTranscriptStore.getState().bySession["child-stream"]?.streaming?.text).toBe("live delta");

	const active = useSubagentSessionsStore.getState().activeView;
	if (!active) throw new Error("expected activeView");
	render(<SubagentSessionView active={active} parentTitle="Parent Task" />);
	expect(screen.getByTestId("subagent-blocked-banner").textContent).toContain("Approve drop?");
});
