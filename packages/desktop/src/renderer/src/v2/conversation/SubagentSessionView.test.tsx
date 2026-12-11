// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { emptyTranscript, type SessionMeta, type SubagentLifecycleEvent } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initI18n, useI18nStore } from "../../i18n";
import { en } from "../../i18n/en";
import { zh } from "../../i18n/zh";
import { deriveProjects, deriveSessions } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useSubagentSessionsStore } from "../../stores/subagent-sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { ActiveSubagentsPill } from "./ActiveSubagentsPill";
import { SubagentRunsStrip } from "./SubagentRunPreview";
import { SubagentSessionView } from "./SubagentSessionView";

const mockPi = {
	openSubagentSession: vi.fn<(id: string) => Promise<SessionMeta>>(),
	sendSubagentMessage: vi.fn(),
	stopSubagentSession: vi.fn(),
	getSessionMessages: vi.fn(),
	getPendingQueue: vi.fn(),
	getFollowUpMessages: vi.fn(),
};

vi.mock("../../api", () => ({
	getPi: () => mockPi,
}));

vi.mock("../../components/chat/MessageList", () => ({
	MessageList: ({ sessionId }: { sessionId?: string | null }) => (
		<div data-testid="mock-child-message-list" data-session-id={sessionId ?? ""} />
	),
}));

const BASE_EVENT: SubagentLifecycleEvent = {
	type: "subagent_lifecycle",
	runId: "run-1",
	dispatchId: "disp-1",
	parentSessionId: "parent-1",
	childSessionId: "child-1",
	botName: "analysis",
	lifecycleState: "running",
	revision: 1,
	resumable: true,
};

const LIVE_META: SessionMeta = {
	sessionId: "child-1",
	sessionKind: "subagent",
	parentSessionId: "parent-1",
	botName: "analysis",
	runId: "run-1",
	cwd: "/repo/demo",
	active: true,
	readOnly: false,
	messageCount: 1,
	createdAt: 2000,
};

function seedLiveChildView() {
	useSubagentSessionsStore.setState({
		sessionMetaById: { "child-live": { ...LIVE_META, sessionId: "child-live", botName: "reviewer" } },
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
	});
	useTranscriptStore.setState({ bySession: {} });
	useUiStore.setState({ resourcePreview: null });
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

it("projects running -> blocked monotonically and opens child view from pill & card", async () => {
	mockPi.openSubagentSession.mockResolvedValue(LIVE_META);
	useSubagentSessionsStore.getState().applyLifecycle(BASE_EVENT);
	render(
		<>
			<ActiveSubagentsPill runs={[]} />
			<SubagentRunsStrip
				runs={[
					{
						key: "run-1",
						runId: "run-1",
						agent: "analysis",
						from: "main",
						to: "analysis",
						status: "running",
					},
				]}
			/>
		</>,
	);
	expect(screen.getByTestId("active-subagents-trigger")).toBeTruthy();

	act(() => {
		useSubagentSessionsStore.getState().applyLifecycle({
			...BASE_EVENT,
			lifecycleState: "blocked",
			outcome: "blocked",
			revision: 2,
			needsInputReason: "请确认是否覆盖旧表",
		});
		useSubagentSessionsStore.getState().applyLifecycle({ ...BASE_EVENT, revision: 1 });
	});
	expect(screen.getByTestId("subagent-run-status").textContent).toBe("待介入");
	expect(screen.getByTestId("subagent-dispatch-card").className).toContain("is-blocked");

	fireEvent.click(screen.getByTestId("active-subagents-trigger"));
	fireEvent.click(screen.getByTestId("active-subagent-enter"));
	await waitFor(() => expect(mockPi.openSubagentSession).toHaveBeenCalledWith("child-1"));

	act(() => useSubagentSessionsStore.getState().closeChildView());
	fireEvent.click(screen.getByTestId("subagent-run-row"));
	fireEvent.click(screen.getByTestId("subagent-enter-session"));
	await waitFor(() => expect(mockPi.openSubagentSession).toHaveBeenCalledTimes(2));
});

it("renders Handoff v2 receipt on completion and clears active pill", () => {
	useSubagentSessionsStore.getState().applyLifecycle(BASE_EVENT);
	render(
		<>
			<ActiveSubagentsPill runs={[]} />
			<SubagentRunsStrip
				runs={[
					{
						key: "run-1",
						runId: "run-1",
						agent: "analysis",
						from: "main",
						to: "analysis",
						status: "running",
					},
				]}
			/>
		</>,
	);
	fireEvent.click(screen.getByTestId("subagent-run-row"));
	act(() => {
		useSubagentSessionsStore.getState().applyLifecycle({
			...BASE_EVENT,
			lifecycleState: "completed",
			outcome: "succeeded",
			revision: 3,
			resumable: false,
			reportPath: "results/summary.md",
			artifacts: [{ path: "results/table.csv", kind: "data", summary: "Normalized metrics" }],
			checksRun: [{ name: "pytest", status: "passed", summary: "12 passed" }],
			summary: "All figures verified",
		});
	});
	expect(screen.getByTestId("subagent-run-status").textContent).toBe("完成");
	expect(screen.getByTestId("subagent-handoff-card").textContent).toContain("results/summary.md");
	expect(screen.queryByTestId("active-subagents-trigger")).toBeNull();
});

it("sends IME-safe steer messages, stops child, and exits on Escape", async () => {
	mockPi.sendSubagentMessage.mockResolvedValue({ delivered: "steer" });
	mockPi.stopSubagentSession.mockResolvedValue(undefined);
	const active = seedLiveChildView();
	render(<SubagentSessionView active={active} parentTitle="Parent Task" />);

	expect(screen.getByTestId("mock-child-message-list").getAttribute("data-session-id")).toBe("child-live");
	const input = screen.getByTestId("subagent-composer-input");
	fireEvent.change(input, { target: { value: "先核对表 2 置信区间" } });
	fireEvent.keyDown(input, { key: "Enter", isComposing: true });
	expect(mockPi.sendSubagentMessage).not.toHaveBeenCalled();

	fireEvent.keyDown(input, { key: "Enter", isComposing: false });
	await waitFor(() =>
		expect(mockPi.sendSubagentMessage).toHaveBeenCalledWith(
			"child-live",
			"parent-1",
			"先核对表 2 置信区间",
			"steer",
		),
	);

	fireEvent.click(screen.getByTestId("subagent-stop-button"));
	await waitFor(() => expect(mockPi.stopSubagentSession).toHaveBeenCalledWith("child-live", "parent-1"));
	fireEvent.keyDown(window, { key: "Escape", isComposing: false });
	expect(useSubagentSessionsStore.getState().activeView).toBeNull();
});

it("enforces 3-item followUp queue cap and shows warning banner", () => {
	const active = seedLiveChildView();
	const { rerender } = render(<SubagentSessionView active={active} parentTitle="Parent Task" />);

	fireEvent.click(
		within(screen.getByTestId("subagent-session-composer")).getByRole("button", { name: "排队跟进" }),
	);
	act(() => {
		useTranscriptStore.setState({
			bySession: {
				"child-live": {
					...emptyTranscript(),
					pendingPermissions: [],
					agentActive: true,
					pendingMessages: [
						{ id: "q1", kind: "followUp", text: "1", createdAt: 1, pendingOrder: 1 },
						{ id: "q2", kind: "followUp", text: "2", createdAt: 2, pendingOrder: 2 },
						{ id: "q3", kind: "followUp", text: "3", createdAt: 3, pendingOrder: 3 },
					],
				},
			},
		});
	});
	rerender(<SubagentSessionView active={active} parentTitle="Parent Task" />);
	expect(screen.getByTestId("subagent-queue-counter").textContent).toContain("3/3");
	expect(screen.getByTestId("subagent-queue-full-banner")).toBeTruthy();
	expect((screen.getByTestId("subagent-composer-submit") as HTMLButtonElement).disabled).toBe(true);
});

it("renders read-only banner for stopped_without_report and historical archives", () => {
	useSubagentSessionsStore.setState({
		sessionMetaById: {
			"child-old": { ...LIVE_META, sessionId: "child-old", active: false, readOnly: true },
		},
	});
	render(
		<SubagentSessionView
			active={{
				parentSessionId: "parent-1",
				childSessionId: "child-old",
				runId: "run-old",
				botName: "analysis",
				run: {
					key: "run-old",
					runId: "run-old",
					agent: "analysis",
					lifecycleState: "stopped_without_report",
					outcome: "stopped_without_report",
					resumable: false,
					status: "error",
				},
			}}
			parentTitle="Parent Task"
		/>,
	);
	expect(screen.queryByTestId("subagent-session-composer")).toBeNull();
	expect(screen.getByTestId("subagent-readonly-banner")).toBeTruthy();
	expect(screen.getByTestId("subagent-stopped-no-report-banner")).toBeTruthy();
	expect(screen.queryByTestId("subagent-stop-button")).toBeNull();
	fireEvent.click(screen.getByTestId("subagent-back-to-parent"));
	expect(useSubagentSessionsStore.getState().activeView).toBeNull();
});

it("excludes sessionKind === subagent from sidebar project & session lists", () => {
	const allSessions: SessionMeta[] = [
		{
			sessionId: "main-1",
			sessionKind: "main",
			cwd: "/repo/demo",
			sessionFile: "/tmp/main.jsonl",
			active: true,
			messageCount: 3,
			createdAt: 1000,
		},
		{ ...LIVE_META, sessionId: "sub-1", sessionFile: "/tmp/subagents/sub-1.jsonl" },
	];
	expect(deriveProjects({ allSessions, addedProjects: [] })[0]?.sessionCount).toBe(1);
	expect(
		deriveSessions({ allSessions, selectedCwd: "/repo/demo", search: "" }).map((s) => s.sessionId),
	).toEqual(["main-1"]);
});

it("keeps zh/en i18n keys aligned and uses semantic tokens + container queries in CSS", () => {
	expect(Object.keys(zh.subagentActivity).sort()).toEqual(Object.keys(en.subagentActivity).sort());
	const css = readFileSync(resolve(import.meta.dirname, "subagent-session-view.css"), "utf8");
	expect(css).toContain("container-type: inline-size");
	expect(css).toContain("@container");
	expect(css).toContain("field-sizing: content");
	expect(css).toContain("var(--color-surface)");
	expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
});
