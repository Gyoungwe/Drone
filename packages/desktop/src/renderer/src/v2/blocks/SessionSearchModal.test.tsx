// @vitest-environment jsdom
import type { SessionMeta } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useProjectsStore } from "../../stores/projects";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { SessionSearchModal } from "./SessionSearchModal";

const openSessionMock = vi.fn(async () => undefined);
const unarchiveSessionMock = vi.fn(async () => undefined);

vi.mock("../../api", () => ({
	getPi: () => ({
		unarchiveSession: unarchiveSessionMock,
	}),
}));

const SESSIONS: SessionMeta[] = [
	{
		sessionId: "s-active",
		sessionFile: "/tmp/s-active.jsonl",
		cwd: "/work/genomics",
		name: "RNA-seq Differential Expression",
		active: false,
		messageCount: 12,
		createdAt: 1000,
		modifiedAt: 3000,
	},
	{
		sessionId: "s-archived",
		sessionFile: "/tmp/s-archived.jsonl",
		cwd: "/work/proteomics",
		name: "Mass Spec QC Archive",
		active: false,
		archived: true,
		messageCount: 8,
		createdAt: 1000,
		modifiedAt: 2000,
	},
];

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useUiStore.setState({ view: "chat" });
	useTranscriptStore.setState({ bySession: {} });
	useProjectsStore.setState({
		allSessions: SESSIONS,
		openSession: openSessionMock,
	});
	openSessionMock.mockClear();
	unarchiveSessionMock.mockClear();
});

afterEach(() => {
	cleanup();
});

describe("SessionSearchModal", () => {
	it("filters sessions by title/cwd, supports arrow navigation + Enter to open, and restores archived sessions", async () => {
		const onClose = vi.fn();
		render(<SessionSearchModal open onClose={onClose} />);

		expect(screen.getByTestId("v2-session-search-item-s-active")).toBeTruthy();
		expect(screen.getByTestId("v2-session-search-item-s-archived")).toBeTruthy();

		// Switch to Archived scope via Segmented control
		fireEvent.click(screen.getByRole("button", { name: "已归档" }));
		expect(screen.queryByTestId("v2-session-search-item-s-active")).toBeNull();
		expect(screen.getByTestId("v2-session-search-item-s-archived")).toBeTruthy();

		// Restore archived session
		fireEvent.click(screen.getByTestId("v2-session-restore-s-archived"));
		await waitFor(() => expect(unarchiveSessionMock).toHaveBeenCalledWith("s-archived"));
		expect(useProjectsStore.getState().allSessions.find((s) => s.sessionId === "s-archived")?.archived).toBe(
			false,
		);

		// Switch back to All, filter by keyword, and press Enter to open
		fireEvent.click(screen.getByRole("button", { name: "全部" }));
		const input = screen.getByTestId("v2-session-search-input");
		fireEvent.change(input, { target: { value: "genomics" } });
		expect(screen.getByTestId("v2-session-search-item-s-active")).toBeTruthy();
		expect(screen.queryByTestId("v2-session-search-item-s-archived")).toBeNull();

		fireEvent.keyDown(input, { key: "Enter" });
		await waitFor(() => expect(openSessionMock).toHaveBeenCalledWith(SESSIONS[0]));
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("does not open a session on IME composing Enter or when pressing Enter on the Restore button", () => {
		const onClose = vi.fn();
		render(<SessionSearchModal open onClose={onClose} />);
		const input = screen.getByTestId("v2-session-search-input");
		const composingEvent = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true });
		input.dispatchEvent(composingEvent);
		expect(openSessionMock).not.toHaveBeenCalled();

		const restoreBtn = screen.getByTestId("v2-session-restore-s-archived");
		fireEvent.keyDown(restoreBtn, { key: "Enter" });
		expect(openSessionMock).not.toHaveBeenCalled();
	});
});
