// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useContextMenuStore } from "../../components/ui/ContextMenu";
import { useI18nStore } from "../../i18n";
import { setDailyDirForTest } from "../../lib/daily";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { SelectionFloatBar } from "../knowledge/ReaderHighlightBar";
import { clampFloatingLeft } from "../knowledge/use-reader-highlights";
import { ProvidersTab } from "../settings/ProvidersTab";
import { LiteratureView } from "./LiteratureView";
import { TranslationModelChip } from "./TranslationModelChip";
import { useTranslationModelStore } from "./translation-model-store";
import { clearInlineTranslationCache, useInlineTranslation } from "./use-inline-translation";

vi.stubGlobal("React", React);

vi.mock("markstream-react", () => ({
	default: ({ content }: { content: string }) => <div data-testid="mock-md">{content}</div>,
}));

function installMockPi(overrides: Record<string, unknown> = {}) {
	const pi = {
		getTranslationModel: vi.fn(async () => null),
		setTranslationModel: vi.fn(async (ref: string | null) => ref),
		translateLiteratureSelection: vi.fn(async (input: { text: string; mode: string }) => ({
			translation: `译文：${input.text}`,
			terms: [{ term: "TOX", meaning: "T细胞耗竭转录因子" }],
			modelUsed: "deepseek/deepseek-chat",
		})),
		previewFile: vi.fn(async (filePath: string) => ({
			kind: "text",
			path: filePath,
			name: filePath.split("/").pop() ?? "paper.md",
			size: 120,
			mimeType: "text/markdown",
			text: "# TOX in CD8+ T-cell exhaustion\n\nTOX drives exhaustion (BH FDR < 0.01).",
		})),
		pickPath: vi.fn(async () => "/papers/tox-2025.md"),
		memoryCreate: vi.fn(async () => ({ ref: { kind: "file", file: "mem-1" } })),
		createSession: vi.fn(async (input: { cwd: string; initialBotId?: string }) => ({
			sessionId: "s-lit-companion-1",
			cwd: input.cwd,
			active: true,
			messageCount: 0,
			createdAt: Date.now(),
			botId: input.initialBotId ?? "literature",
		})),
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
	clearInlineTranslationCache();
	useI18nStore.setState({ language: "zh" });
	useTranslationModelStore.setState({ modelRef: "", loaded: false });
	useContextMenuStore.setState({ menu: null });
	useSessionsStore.setState({
		cwd: "/workspace/bio",
		models: [
			{
				provider: "deepseek",
				providerName: "DeepSeek",
				id: "deepseek-chat",
				label: "DeepSeek V3",
				authed: true,
			},
			{
				provider: "anthropic",
				providerName: "Anthropic",
				id: "claude-haiku",
				label: "Claude Haiku",
				authed: true,
			},
		],
	});
	useUiStore.setState({ view: "literature", literatureTarget: null });
});

afterEach(() => {
	cleanup();
});

describe("useInlineTranslation", () => {
	it("caches repeated selections and dismisses on Escape", async () => {
		const pi = installMockPi();
		const { result } = renderHook(() => useInlineTranslation({ title: "Nature 2025" }));
		const sel = { text: "TOX drives exhaustion", pageOrRange: "p.1", top: 60, left: 120 };

		act(() => result.current.translate(sel, "translate"));
		await waitFor(() => expect(result.current.active?.loading).toBe(false));
		expect(result.current.active?.result?.translation).toBe("译文：TOX drives exhaustion");
		expect(result.current.active?.fromCache).toBe(false);
		expect(pi.translateLiteratureSelection).toHaveBeenCalledTimes(1);

		act(() => result.current.translate(sel, "translate"));
		expect(result.current.active?.fromCache).toBe(true);
		expect(pi.translateLiteratureSelection).toHaveBeenCalledTimes(1);

		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		});
		expect(result.current.active).toBeNull();
	});

	it("ignores stale responses when a newer selection supersedes an in-flight request", async () => {
		let resolveFirst!: (val: { translation: string; terms: []; modelUsed: string }) => void;
		const firstPromise = new Promise<{ translation: string; terms: []; modelUsed: string }>((r) => {
			resolveFirst = r;
		});
		const pi = installMockPi({
			translateLiteratureSelection: vi
				.fn()
				.mockImplementationOnce(() => firstPromise)
				.mockImplementationOnce(async () => ({
					translation: "第二次翻译结果",
					terms: [],
					modelUsed: "deepseek/deepseek-chat",
				})),
		});

		const { result } = renderHook(() => useInlineTranslation({}));
		act(() =>
			result.current.translate(
				{ text: "first sentence", pageOrRange: "p.1", top: 10, left: 10 },
				"translate",
			),
		);
		act(() =>
			result.current.translate(
				{ text: "second sentence", pageOrRange: "p.1", top: 20, left: 20 },
				"translate",
			),
		);

		await waitFor(() => expect(result.current.active?.result?.translation).toBe("第二次翻译结果"));
		await act(async () => {
			resolveFirst({ translation: "过期的第一次结果", terms: [], modelUsed: "deepseek/deepseek-chat" });
			await Promise.resolve();
		});
		expect(result.current.active?.result?.translation).toBe("第二次翻译结果");
		expect(pi.translateLiteratureSelection).toHaveBeenCalledTimes(2);
	});
});

describe("TranslationModelChip & LiteratureView", () => {
	it("switches translation model via context menu and syncs useTranslationModelStore", async () => {
		const pi = installMockPi();
		render(<TranslationModelChip />);
		const chip = screen.getByTestId("lit-translation-model-chip");
		await waitFor(() => expect(pi.getTranslationModel).toHaveBeenCalled());
		expect(chip.textContent).toContain("自动");

		fireEvent.click(chip);
		const groups = useContextMenuStore.getState().menu?.groups ?? [];
		const haikuItem = groups.flat().find((item) => item.id === "translation-model-anthropic/claude-haiku");
		expect(haikuItem).toBeDefined();

		act(() => haikuItem?.onSelect());
		await waitFor(() => expect(useTranslationModelStore.getState().modelRef).toBe("anthropic/claude-haiku"));
		expect(chip.textContent).toContain("Claude Haiku");
		expect(pi.setTranslationModel).toHaveBeenCalledWith("anthropic/claude-haiku");
	});

	it("opens a local Markdown paper via literatureTarget and renders topbar controls", async () => {
		installMockPi();
		act(() => {
			useUiStore.getState().openLiteratureReader({ path: "/papers/tox-2025.md", title: "TOX Paper" });
		});
		render(<LiteratureView />);
		await waitFor(() => expect(screen.getByTestId("lit-md-canvas")).toBeTruthy());
		expect(screen.getByTestId("lit-tool-annotate")).toBeTruthy();
		expect(screen.getByTestId("lit-tool-translate")).toBeTruthy();
		expect(screen.getByTestId("lit-tool-parallel")).toBeTruthy();
		expect(screen.getByTestId("lit-translation-model-chip")).toBeTruthy();
		expect(screen.getByTestId("lit-ask-dragonfly-btn")).toBeTruthy();
		expect(screen.getByTestId("lit-side-notes")).toBeTruthy();
	});
	it("renders 4th default model row in Settings ProvidersTab and syncs with TranslationModelChip", async () => {
		useSettingsStore.setState({ providers: [], refresh: vi.fn(async () => undefined) });
		const pi = installMockPi({
			loadUiState: vi.fn(async () => ({})),
			getSummaryModel: vi.fn(async () => null),
			getSearchModel: vi.fn(async () => null),
		});
		render(
			<>
				<ProvidersTab />
				<TranslationModelChip />
			</>,
		);
		const select = await screen.findByLabelText("文献翻译模型");
		fireEvent.change(select, { target: { value: "deepseek/deepseek-chat" } });
		await waitFor(() => expect(pi.setTranslationModel).toHaveBeenCalledWith("deepseek/deepseek-chat"));
		await waitFor(() =>
			expect(screen.getByTestId("lit-translation-model-chip").textContent).toContain("DeepSeek V3"),
		);
	});
});

describe("Floating toolbar clamping & narrow-canvas safety", () => {
	it("clamps SelectionFloatBar left coordinate within container edges and centers on narrow stages", () => {
		expect(clampFloatingLeft(10, 800, 185, 12)).toBe(197);
		expect(clampFloatingLeft(790, 800, 185, 12)).toBe(603);
		expect(clampFloatingLeft(400, 800, 185, 12)).toBe(400);
		expect(clampFloatingLeft(320, 350, 185, 12)).toBe(175);

		render(
			<SelectionFloatBar
				selection={{
					text: "TOX drives exhaustion",
					pageOrRange: "p.1",
					top: 40,
					left: 790,
					containerWidth: 800,
				}}
				onHighlight={vi.fn()}
				onClear={vi.fn()}
				onTranslate={vi.fn()}
				onSaveMemory={vi.fn()}
				onAskDragonfly={vi.fn()}
			/>,
		);
		const bar = screen.getByTestId("kn-selection-toolbar");
		expect(bar.style.getPropertyValue("--float-left")).toBe("603px");
		expect(bar.querySelectorAll("button").length).toBe(5);
	});
});

function stubSelectionForNode(textNode: Text, selectedText: string) {
	const rect = { top: 80, left: 40, width: 100, height: 16, right: 140, bottom: 96, x: 40, y: 80 };
	const range = { commonAncestorContainer: textNode, getBoundingClientRect: () => rect } as unknown as Range;
	vi.spyOn(window, "getSelection").mockReturnValue({
		isCollapsed: false,
		rangeCount: 1,
		toString: () => selectedText,
		getRangeAt: () => range,
		removeAllRanges: vi.fn(),
	} as unknown as Selection);
}

describe("T805b popover-free reading trail", () => {
	it("streams selection translations into the right pane without a popover and isolates paper switches", async () => {
		let resolvePaperA!: (val: { translation: string; terms: []; modelUsed: string }) => void;
		const paperAPromise = new Promise<{ translation: string; terms: []; modelUsed: string }>((r) => {
			resolvePaperA = r;
		});
		installMockPi({ translateLiteratureSelection: vi.fn().mockImplementationOnce(() => paperAPromise) });

		act(() => {
			useUiStore.getState().openLiteratureReader({ path: "/papers/paper-a.md", title: "Paper A" });
		});
		render(<LiteratureView />);
		await waitFor(() => expect(screen.getByTestId("lit-md-canvas")).toBeTruthy());

		stubSelectionForNode(screen.getByTestId("mock-md").firstChild as Text, "TOX drives");
		fireEvent.mouseUp(screen.getByTestId("lit-md-canvas"));
		fireEvent.click(await screen.findByTestId("sel-bar-translate"));
		expect(screen.queryByTestId("lit-translation-popover")).toBeNull();
		expect(screen.queryByTestId("kn-selection-toolbar")).toBeNull();
		expect(screen.getByTestId("lit-pinned-note").dataset.status).toBe("pending");

		act(() => {
			useUiStore.getState().openLiteratureReader({ path: "/papers/paper-b.md", title: "Paper B" });
		});
		await waitFor(() => expect(screen.queryByTestId("lit-pinned-note")).toBeNull());

		await act(async () => {
			resolvePaperA({
				translation: "Paper A late translation",
				terms: [],
				modelUsed: "deepseek/deepseek-chat",
			});
			await Promise.resolve();
		});
		expect(screen.queryByTestId("lit-pinned-note")).toBeNull();
		const stored = JSON.parse(localStorage.getItem("drone:v2:lit:notes") ?? "{}");
		expect(stored["/papers/paper-a.md"][0].translation).toBe("Paper A late translation");
		vi.restoreAllMocks();
	});
});

function seedProjectSessionForCompanionTest() {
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
}

describe("T805b reading-order trail", () => {
	it("expands the side pane, drops repeats within 2s, and appends later re-reads in reading order", async () => {
		installMockPi();
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
		act(() => {
			useUiStore.getState().openLiteratureReader({ path: "/papers/tox-2025.md", title: "TOX Paper" });
		});
		render(<LiteratureView />);
		await waitFor(() => expect(screen.getByTestId("lit-md-canvas")).toBeTruthy());
		fireEvent.click(screen.getByTestId("v2-side-toggle"));
		expect(screen.queryByTestId("lit-side-notes")).toBeNull();

		const textNode = screen.getByTestId("mock-md").firstChild as Text;
		const translateSelection = async (text: string) => {
			stubSelectionForNode(textNode, text);
			fireEvent.mouseUp(screen.getByTestId("lit-md-canvas"));
			fireEvent.click(await screen.findByTestId("sel-bar-translate"));
		};
		await translateSelection("TOX drives exhaustion");
		await waitFor(() => expect(screen.getByTestId("lit-pinned-note").dataset.status).toBe("done"));
		expect(screen.getByTestId("lit-pinned-note").textContent).toContain("译文：TOX drives exhaustion");
		await translateSelection("TOX drives exhaustion");
		expect(screen.getAllByTestId("lit-pinned-note")).toHaveLength(1);

		nowSpy.mockReturnValue(1_003_000);
		await translateSelection("BH FDR");
		nowSpy.mockReturnValue(1_006_000);
		await translateSelection("TOX drives exhaustion");
		await waitFor(() => expect(screen.getAllByTestId("lit-pinned-note")).toHaveLength(3));
		const cards = screen.getAllByTestId("lit-pinned-note").map((el) => el.textContent ?? "");
		expect(cards[0]).toContain("#1");
		expect(cards[1]).toContain("#2");
		expect(cards[1]).toContain("BH FDR");
		expect(cards[2]).toContain("#3");
		expect(screen.getByTestId("lit-trail-order").dataset.order).toBe("reading");
		fireEvent.click(screen.getByTestId("lit-trail-order"));
		expect(screen.getByTestId("lit-trail-order").dataset.order).toBe("page");
		vi.restoreAllMocks();
	});
});

describe("T804b inline Dragonfly companion & daily space isolation", () => {
	it("stays on literature view, creates companion session in daily dir, supports follow-up and optional open-in-chat", async () => {
		seedProjectSessionForCompanionTest();
		const pi = installMockPi();
		act(() => {
			useUiStore.getState().openLiteratureReader({ path: "/Users/me/Downloads/nature-2025.md" });
		});
		render(<LiteratureView />);
		await waitFor(() => expect(screen.getByTestId("lit-md-canvas")).toBeTruthy());

		fireEvent.click(screen.getByTestId("lit-ask-dragonfly-btn"));
		await waitFor(() => expect(pi.createSession).toHaveBeenCalledTimes(1));
		expect(pi.createSession).toHaveBeenCalledWith(
			expect.objectContaining({ cwd: "/home/test/.drone/daily", initialBotId: "literature" }),
		);
		expect(useUiStore.getState().view).toBe("literature");
		expect(useSessionsStore.getState().activeSessionId).toBe("s-project-main");
		expect(useSessionsStore.getState().cwd).toBe("/workspace/bio");
		expect(screen.getByTestId("lit-side-dragonfly")).toBeTruthy();

		act(() => {
			useTranscriptStore.getState().loadHistory("s-lit-companion-1", [
				{
					kind: "assistant",
					id: "m-1",
					text: "该论文揭示了 TOX 在耗竭 T 细胞中的核心调控作用。",
					thinking: "",
					tools: [],
					timestamp: Date.now(),
				},
			]);
		});
		expect(screen.getByTestId("lit-dragonfly-msg-assistant").textContent).toContain("TOX");

		fireEvent.change(screen.getByTestId("lit-dragonfly-input"), { target: { value: "样本量是多少？" } });
		fireEvent.click(screen.getByTestId("lit-dragonfly-send"));
		await waitFor(() => expect(pi.prompt).toHaveBeenCalledWith("s-lit-companion-1", "样本量是多少？"));
		expect(pi.createSession).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByTestId("lit-dragonfly-open-chat"));
		expect(useUiStore.getState().view).toBe("chat");
		expect(useSessionsStore.getState().activeSessionId).toBe("s-lit-companion-1");
		setDailyDirForTest(null);
	});
});
