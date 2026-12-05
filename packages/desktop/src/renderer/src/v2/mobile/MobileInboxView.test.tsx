// @vitest-environment jsdom
import type { ItemRecord } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { NEW_SESSION_DRAFT_KEY, useDraftStore } from "../../stores/drafts";
import { useItemsStore } from "../../stores/items";
import { useSessionsStore } from "../../stores/sessions";
import { useUiStore } from "../../stores/ui";
import { useMobileLinkPrefs } from "../settings/mobile-link-prefs";
import { MobileInboxView } from "./MobileInboxView";
import { MobileTopBar } from "./MobileTopBar";
import { useMobileNavStore } from "./use-mobile-layout";

vi.stubGlobal("React", React);

const mocks = vi.hoisted(() => ({
	listItems: vi.fn(),
	listWaits: vi.fn(),
	answerItem: vi.fn(),
	onItemsChanged: vi.fn(() => () => undefined),
	listBots: vi.fn(),
	listBotRuns: vi.fn(),
}));

vi.mock("../../api", () => ({
	getPi: () => mocks,
}));

const sampleNeedsYou: ItemRecord = {
	id: "item-1",
	projectId: "proj-1",
	title: "确认 RNA-seq 差异表达阈值",
	doneMeans: "完成火山图与富集分析导出",
	description: "两组样本批次效应已校正，请确认 FDR 阈值",
	status: "needs_you",
	asks: [
		{
			id: "ask-1",
			question: "是否采用 FDR < 0.05 且 |log2FC| >= 1 作为默认筛选标准？",
			options: ["采用默认阈值继续", "放宽至 FDR < 0.1"],
			recommended: 0,
		},
	],
	comments: [],
	linkedSessions: ["sess-1"],
	linkedRuns: [],
	linkedHandoffs: [],
	linkedArtifacts: [],
	version: 1,
	createdAt: "2026-12-05T08:00:00.000Z",
	updatedAt: "2026-12-05T08:10:00.000Z",
};

beforeEach(() => {
	vi.clearAllMocks();
	useI18nStore.setState({ language: "zh" });
	useMobileLinkPrefs.setState({ enabled: true, accessMode: "collaborate" });
	useMobileNavStore.setState({ tab: "inbox", hubSection: "projects" });
	useUiStore.setState({ view: "chat" });
	useSessionsStore.setState({ activeSessionId: null });
	useDraftStore.setState({ bySession: {} });
	useItemsStore.setState({ items: [], waits: [], needsYouCount: 0, loaded: false, loading: false });
	useBotsStore.setState({ rows: [], lastRuns: {}, loaded: false, loading: false });

	mocks.listItems.mockResolvedValue([sampleNeedsYou]);
	mocks.listWaits.mockResolvedValue([]);
	mocks.answerItem.mockResolvedValue({ ...sampleNeedsYou, status: "in_progress" });
	mocks.listBots.mockResolvedValue([]);
	mocks.listBotRuns.mockResolvedValue({ runs: [] });
});

afterEach(() => {
	cleanup();
});

describe("MobileInboxView", () => {
	it("loads real items and submits an option via getPi().answerItem", async () => {
		render(<MobileInboxView />);

		await waitFor(() => {
			expect(screen.getByTestId("v2-mobile-needs-you-card")).toBeTruthy();
		});
		expect(screen.getByTestId("v2-mobile-needs-you-count").textContent).toBe("1");

		mocks.listItems.mockResolvedValueOnce([]);
		fireEvent.click(screen.getByTestId("v2-mobile-opt-recommended"));

		await waitFor(() => {
			expect(mocks.answerItem).toHaveBeenCalledWith("item-1", "采用默认阈值继续");
		});
	});

	it("renders empty state when there are no needs_you items", async () => {
		mocks.listItems.mockResolvedValue([]);
		render(<MobileInboxView />);

		await waitFor(() => {
			expect(screen.getByTestId("v2-mobile-inbox-empty")).toBeTruthy();
		});
		expect(screen.getByTestId("v2-mobile-needs-you-count").textContent).toBe("0");
	});

	it("fills catch-up prompt into draft and switches to chat tab", async () => {
		mocks.listItems.mockResolvedValue([]);
		render(<MobileInboxView />);

		await waitFor(() => {
			expect(screen.getByTestId("v2-mobile-catchup-btn")).toBeTruthy();
		});

		fireEvent.click(screen.getByTestId("v2-mobile-catchup-btn"));
		expect(useMobileNavStore.getState().tab).toBe("chat");
		expect(useUiStore.getState().view).toBe("chat");
		expect(useDraftStore.getState().bySession[NEW_SESSION_DRAFT_KEY]?.text).toContain("外出期间");
	});

	it("hides decision controls and top-bar new-task button in readonly mode", async () => {
		act(() => {
			useMobileLinkPrefs.setState({ accessMode: "readonly" });
		});
		render(
			<>
				<MobileTopBar />
				<MobileInboxView />
			</>,
		);

		await waitFor(() => {
			expect(screen.getByTestId("v2-mobile-needs-you-card")).toBeTruthy();
		});
		expect(screen.queryByTestId("v2-mobile-opt-recommended")).toBeNull();
		expect(screen.queryByTestId("v2-mobile-catchup-btn")).toBeNull();
		expect(screen.queryByTestId("v2-mobile-new-task")).toBeNull();
		expect(screen.getByTestId("v2-mobile-mode-pill").textContent).toContain("仅观察");
	});
});

describe("MobileInboxView guards & navigation", () => {
	it("guards CJK IME composition Enter and prevents rapid double-submit re-entrancy", async () => {
		let resolveAnswer!: (value: ItemRecord) => void;
		mocks.answerItem.mockImplementation(
			() =>
				new Promise<ItemRecord>((resolve) => {
					resolveAnswer = resolve;
				}),
		);
		render(<MobileInboxView />);

		await waitFor(() => {
			expect(screen.getByTestId("v2-mobile-needs-you-card")).toBeTruthy();
		});

		const input = screen.getByLabelText("输入补充说明或直接回复…") as HTMLInputElement;
		expect(input.id).toBeTruthy();
		fireEvent.change(input, { target: { value: "使用主分析方案" } });

		// CJK IME composing Enter (isComposing / keyCode 229) must NOT submit
		fireEvent.keyDown(input, { key: "Enter", isComposing: true });
		fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
		expect(mocks.answerItem).not.toHaveBeenCalled();

		// Rapid double-Enter + button click before async answer resolves must submit exactly once
		fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
		fireEvent.keyDown(input, { key: "Enter", keyCode: 13 });
		fireEvent.click(screen.getByTestId("v2-mobile-opt-recommended"));
		expect(mocks.answerItem).toHaveBeenCalledTimes(1);
		expect(mocks.answerItem).toHaveBeenCalledWith("item-1", "使用主分析方案");

		mocks.listItems.mockResolvedValueOnce([]);
		await act(async () => {
			resolveAnswer({ ...sampleNeedsYou, status: "in_progress" });
		});
		await waitFor(() => {
			expect(screen.getByTestId("v2-mobile-inbox-empty")).toBeTruthy();
		});
	});

	it("syncs ui view when switching to hub so opening a chat session transitions back to chat", () => {
		useMobileNavStore.getState().setTab("hub");
		expect(useUiStore.getState().view).toBe("projects");

		useMobileNavStore.getState().setHubSection("bots");
		expect(useUiStore.getState().view).toBe("bots");

		// Simulate ProjectsView / BotSettingsView navigating to chat via useUiStore.setView("chat")
		useUiStore.getState().setView("chat");
		useMobileNavStore.getState().syncFromUiView(useUiStore.getState().view);
		expect(useMobileNavStore.getState().tab).toBe("chat");
	});
});
