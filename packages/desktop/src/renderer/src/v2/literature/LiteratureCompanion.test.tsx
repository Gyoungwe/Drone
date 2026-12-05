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
import type { CompanionAnchor } from "./literature-storage";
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
		translateLiteratureSelection: vi.fn(async (input: { text: string }) => ({
			translation: `译文：${input.text}`,
			terms: [],
			modelUsed: "deepseek/deepseek-chat",
		})),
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
	Element.prototype.scrollIntoView = vi.fn(async () => undefined);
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
	vi.restoreAllMocks();
});

function stubSelection(selectedText: string) {
	const textNode = screen.getByTestId("mock-md").firstChild as Text;
	const rect = { top: 80, left: 40, width: 100, height: 16, right: 140, bottom: 96, x: 40, y: 80 };
	const range = { commonAncestorContainer: textNode, getBoundingClientRect: () => rect } as unknown as Range;
	vi.spyOn(window, "getSelection").mockReturnValue({
		isCollapsed: false,
		rangeCount: 1,
		toString: () => selectedText,
		getRangeAt: () => range,
		removeAllRanges: vi.fn(),
	} as unknown as Selection);
	fireEvent.mouseUp(screen.getByTestId("lit-md-canvas"));
}

async function openPaperOne() {
	const pi = installMockPi(async () => ({
		sessionId: "s-lit-trail",
		cwd: "/home/test/.drone/daily",
		active: true,
		messageCount: 0,
		createdAt: Date.now(),
		botId: "literature",
	}));
	act(() => {
		useUiStore.getState().openLiteratureReader({ path: "/papers/paper-1.md", title: "Paper 1" });
	});
	render(<LiteratureView />);
	await waitFor(() => expect(screen.getByTestId("lit-md-canvas")).toBeTruthy());
	return pi;
}

function storedHighlights(): unknown[] {
	const map = JSON.parse(localStorage.getItem("drone:v2:reader-highlights") ?? "{}");
	return map["lit:/papers/paper-1.md"] ?? [];
}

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

describe("T805b highlight-on-translate, jump-to-source and outline", () => {
	it("marks translated sentences only while 译后高亮 is on and persists the toggle", async () => {
		await openPaperOne();
		const toggle = screen.getByTestId("lit-highlight-on-translate-toggle");
		expect(toggle.getAttribute("aria-pressed")).toBe("true");
		stubSelection("Body text");
		fireEvent.click(await screen.findByTestId("sel-bar-translate"));
		expect(storedHighlights()).toHaveLength(1);

		fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-pressed")).toBe("false");
		expect(localStorage.getItem("drone.v2.lit.highlightOnTranslate")).toBe("false");
		stubSelection("Paper");
		fireEvent.click(await screen.findByTestId("sel-bar-explain"));
		await waitFor(() => expect(screen.getAllByTestId("lit-pinned-note")).toHaveLength(2));
		expect(storedHighlights()).toHaveLength(1);
	});

	it("smoothly scrolls the reader to the source passage from a note card", async () => {
		await openPaperOne();
		stubSelection("Body text");
		fireEvent.click(await screen.findByTestId("sel-bar-translate"));
		await waitFor(() => expect(screen.getByTestId("lit-pinned-note").dataset.status).toBe("done"));
		const scroll = vi.mocked(Element.prototype.scrollIntoView);
		scroll.mockClear();
		const card = screen.getByTestId("lit-pinned-note");
		fireEvent.click(card.querySelector("[data-testid='lit-jump-source']") as HTMLElement);
		await waitFor(() => expect(scroll).toHaveBeenCalledWith({ behavior: "smooth", block: "center" }));
		expect(scroll.mock.contexts[0]).toBe(screen.getByTestId("mock-md"));
	});

	it("merges notes and companion anchors in the outline and cross-jumps between tabs", async () => {
		const pi = await openPaperOne();
		stubSelection("Body text");
		fireEvent.click(await screen.findByTestId("sel-bar-translate"));
		stubSelection("Paper");
		fireEvent.click(await screen.findByTestId("sel-bar-ask-dragonfly"));
		await waitFor(() => expect(pi.prompt).toHaveBeenCalledTimes(1));

		const entries = screen.getAllByTestId("lit-outline-entry");
		expect(entries).toHaveLength(2);
		expect(entries[0]?.textContent).toContain("#1");
		expect(entries[0]?.textContent).toContain("译");
		expect(entries[1]?.textContent).toContain("伴读");
		expect(screen.getByTestId("lit-outline-mode-trail").textContent).toContain("2");

		const anchors: Record<string, CompanionAnchor[]> = JSON.parse(
			localStorage.getItem("drone:v2:lit:companion-anchors") ?? "{}",
		);
		const anchor = anchors["/papers/paper-1.md"]?.[0];
		expect(anchor?.sourceText).toBe("Paper");
		act(() => {
			useTranscriptStore
				.getState()
				.loadHistory("s-lit-trail", [
					{ kind: "user", id: "u-1", text: anchor?.promptText ?? "", images: [], timestamp: Date.now() },
				]);
		});
		expect(screen.getByTestId("lit-dragonfly-anchor").textContent).toContain("#2");

		fireEvent.click(entries[0] as HTMLElement);
		expect(screen.getByTestId("lit-side-notes")).toBeTruthy();
		fireEvent.click(screen.getAllByTestId("lit-outline-entry")[1] as HTMLElement);
		expect(screen.getByTestId("lit-side-dragonfly")).toBeTruthy();

		fireEvent.click(screen.getByTestId("lit-outline-mode-sections"));
		expect(screen.getByTestId("lit-outline-sections").textContent).toContain("Paper");
	});
});
