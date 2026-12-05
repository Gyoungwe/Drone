// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { setDailyDirForTest } from "../../lib/daily";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { LiteratureView } from "./LiteratureView";
import { resolveScopedPaperCwd } from "./use-literature-actions";

vi.stubGlobal("React", React);

vi.mock("markstream-react", () => ({
	default: ({ content }: { content: string }) => <div data-testid="mock-md">{content}</div>,
}));

type CreatedMeta = {
	sessionId: string;
	cwd: string;
	active: boolean;
	messageCount: number;
	createdAt: number;
	botId: string;
};

function installMockPi(createSession: () => Promise<CreatedMeta>) {
	const pi = {
		getTranslationModel: vi.fn(async () => null),
		previewFile: vi.fn(async (filePath: string) => ({
			kind: "text",
			path: filePath,
			name: filePath.split("/").pop() ?? "paper.md",
			size: 64,
			mimeType: "text/markdown",
			text: "# Paper\n\nBody text.",
		})),
		createSession: vi.fn(createSession),
		prompt: vi.fn(async () => undefined),
		abort: vi.fn(async () => undefined),
		listAllSessions: vi.fn(async () => []),
		listProjectAllowed: vi.fn(async () => []),
		getDailyDir: vi.fn(async () => "/home/test/.drone/daily"),
		saveTabs: vi.fn(async () => undefined),
	};
	(window as unknown as { pi: typeof pi }).pi = pi;
	return pi;
}

beforeEach(() => {
	localStorage.clear();
	useI18nStore.setState({ language: "zh" });
	setDailyDirForTest("/home/test/.drone/daily");
	useTranscriptStore.setState({ bySession: {} });
	useSessionsStore.setState({
		activeSessionId: "s-project-main",
		cwd: "/workspace/bio",
		sessions: [
			{
				sessionId: "s-project-main",
				cwd: "/workspace/bio",
				active: true,
				messageCount: 3,
				createdAt: 1,
			},
		],
	});
	useUiStore.setState({
		view: "literature",
		literatureTarget: null,
		resourcePreview: { href: "/workspace/bio/old.md", label: "old.md", cwd: "/workspace/bio" },
	});
});

afterEach(() => {
	cleanup();
	setDailyDirForTest(null);
});

describe("T804b path scoping & companion concurrency guards", () => {
	it("blocks prefix collision and parent traversal in resolveScopedPaperCwd", () => {
		expect(resolveScopedPaperCwd("/path/proj/paper.pdf", "/path/proj")).toBe("/path/proj");
		expect(resolveScopedPaperCwd("/path/proj-2/paper.pdf", "/path/proj")).toBeUndefined();
		expect(resolveScopedPaperCwd("/path/proj/../secret/paper.pdf", "/path/proj")).toBeUndefined();
	});

	it("deduplicates rapid companion clicks, isolates per-paper sending, and clears stale chat preview", async () => {
		let resolveCreate!: (val: CreatedMeta) => void;
		const createPromise = new Promise<CreatedMeta>((r) => {
			resolveCreate = r;
		});
		const pi = installMockPi(() => createPromise);

		act(() => {
			useUiStore.getState().openLiteratureReader({ path: "/papers/paper-1.md", title: "Paper 1" });
		});
		render(<LiteratureView />);
		await waitFor(() => expect(screen.getByTestId("lit-md-canvas")).toBeTruthy());

		fireEvent.click(screen.getByTestId("lit-ask-dragonfly-btn"));
		fireEvent.click(screen.getByTestId("lit-ask-dragonfly-btn"));

		act(() => {
			useUiStore.getState().openLiteratureReader({ path: "/papers/paper-2.md", title: "Paper 2" });
		});
		await waitFor(() => expect(screen.queryByTestId("lit-dragonfly-stop")).toBeNull());

		await act(async () => {
			resolveCreate({
				sessionId: "s-lit-once",
				cwd: "/home/test/.drone/daily",
				active: true,
				messageCount: 0,
				createdAt: Date.now(),
				botId: "literature",
			});
			await Promise.resolve();
		});
		expect(pi.createSession).toHaveBeenCalledTimes(1);

		act(() => {
			useUiStore.getState().openLiteratureReader({ path: "/papers/paper-1.md", title: "Paper 1" });
		});
		fireEvent.click(await screen.findByTestId("lit-dragonfly-open-chat"));
		expect(useUiStore.getState().view).toBe("chat");
		expect(useUiStore.getState().resourcePreview).toBeNull();
	});
});
