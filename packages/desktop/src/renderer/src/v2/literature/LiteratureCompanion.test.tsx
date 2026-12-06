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

function installMockPi(createSession: () => Promise<CreatedMeta>, overrides: Record<string, unknown> = {}) {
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
		...overrides,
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
		fireEvent.click(screen.getByTestId("lit-tool-annotate"));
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

function seedBookshelfStorage() {
	const now = Date.now();
	localStorage.setItem(
		"drone:v2:lit:recent",
		JSON.stringify([
			{ path: "/papers/tox-2025.md", title: "TOX Exhaustion", ext: "MD", lastOpenedAt: now - 300_000 },
			{
				path: "/papers/liver-atlas.pdf",
				title: "Single-cell Liver Atlas",
				ext: "PDF",
				lastOpenedAt: now - 3_600_000,
				lastPage: 4,
				totalPages: 18,
			},
		]),
	);
	localStorage.setItem(
		"drone:v2:lit:notes",
		JSON.stringify({
			"/papers/liver-atlas.pdf": [
				{
					id: "n-1",
					path: "/papers/liver-atlas.pdf",
					pageOrRange: "p.4",
					mode: "translate",
					sourceText: "Spatial zonation",
					translation: "空间分带",
					terms: [],
					modelUsed: "deepseek/deepseek-chat",
					createdAt: now - 1000,
				},
				{
					id: "n-2",
					path: "/papers/liver-atlas.pdf",
					pageOrRange: "p.4",
					mode: "explain",
					sourceText: "Hepatocyte trajectories",
					translation: "肝细胞发育轨迹",
					terms: [],
					modelUsed: "deepseek/deepseek-chat",
					createdAt: now - 500,
				},
			],
		}),
	);
}

describe("T829 Literature Bookshelf home & reader switching", () => {
	const noopCreate = async (): Promise<CreatedMeta> => ({
		sessionId: "s-noop",
		cwd: "/home/test/.drone/daily",
		active: true,
		messageCount: 0,
		createdAt: Date.now(),
		botId: "literature",
	});

	it("opens bookshelf by default with side pane hidden, merges vault papers, and filters/searches", async () => {
		seedBookshelfStorage();
		installMockPi(noopCreate, {
			knowledgeRead: vi.fn(async () => ({
				state: "bound",
				binding: { vaultId: "v-1", revision: 1, label: "BioVault" },
				project: null,
				index: { coverage: "full", noteCount: 2 },
				recentNotes: [
					{ path: "papers/spatial-omics.md", title: "Spatial Omics Review", kind: "paper", updatedAt: 100 },
					{ path: "/papers/tox-2025.md", title: "Duplicate TOX", kind: "paper", updatedAt: 50 },
				],
			})),
		});
		render(<LiteratureView />);
		expect(screen.getByTestId("v2-lit-bookshelf")).toBeTruthy();
		expect(screen.queryByTestId("lit-md-canvas")).toBeNull();
		expect(screen.queryByTestId("v2-shell-aside")).toBeNull();
		await waitFor(() => expect(screen.getAllByTestId("lit-shelf-card")).toHaveLength(3));
		expect(screen.getByTestId("lit-shelf-count").textContent).toBe("3");
		expect(screen.getByText("读至第 4 / 18 页")).toBeTruthy();
		expect(screen.getByTestId("lit-shelf-card-notes").textContent).toContain("2 条笔记");
		expect(screen.getByTestId("lit-continue-reading").textContent).toContain("TOX Exhaustion");

		fireEvent.click(screen.getByTestId("lit-shelf-filter-journal"));
		expect(screen.getAllByTestId("lit-shelf-card")).toHaveLength(1);
		fireEvent.click(screen.getByTestId("lit-shelf-filter-all"));
		fireEvent.change(screen.getByTestId("lit-shelf-search"), { target: { value: "spatial" } });
		expect(screen.getAllByTestId("lit-shelf-card")).toHaveLength(1);
		expect(screen.getByTestId("lit-shelf-card").textContent).toContain("Spatial Omics Review");
	});

	it("enters reader on card click, returns via back button, continues reading, and removes entries", async () => {
		seedBookshelfStorage();
		installMockPi(noopCreate, {
			knowledgeRead: vi.fn(async () => {
				throw new Error("vault offline");
			}),
		});
		render(<LiteratureView />);
		const cards = screen.getAllByTestId("lit-shelf-card");
		expect(cards).toHaveLength(2);
		fireEvent.click(cards[0]?.querySelector(".v2-lit-card-open") as HTMLElement);
		await waitFor(() => expect(screen.getByTestId("lit-md-canvas")).toBeTruthy());
		expect(screen.getByTestId("lit-back-to-shelf")).toBeTruthy();
		expect(screen.getByTestId("lit-side-notes")).toBeTruthy();

		fireEvent.click(screen.getByTestId("lit-back-to-shelf"));
		expect(screen.getByTestId("v2-lit-bookshelf")).toBeTruthy();
		expect(screen.queryByTestId("v2-shell-aside")).toBeNull();

		fireEvent.click(screen.getByTestId("lit-continue-reading"));
		await waitFor(() => expect(screen.getByTestId("lit-md-canvas")).toBeTruthy());

		fireEvent.click(screen.getByTestId("lit-back-to-shelf"));
		fireEvent.click(screen.getAllByTestId("lit-shelf-remove")[0] as HTMLElement);
		expect(screen.getAllByTestId("lit-shelf-card")).toHaveLength(1);
		expect(JSON.parse(localStorage.getItem("drone:v2:lit:recent") ?? "[]")).toHaveLength(1);
	});
});
