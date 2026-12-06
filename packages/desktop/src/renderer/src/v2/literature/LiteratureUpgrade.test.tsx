// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useUiStore } from "../../stores/ui";
import { clearCoverThumbCacheForTest } from "./LiteratureCoverThumb";
import { LiteratureView } from "./LiteratureView";
import { inferLiteratureCategory } from "./literature-categories";
import { clearInlineTranslationCache } from "./use-inline-translation";
import { useGhostFreePdfRender } from "./use-lit-pdf-reader";

vi.stubGlobal("React", React);

vi.mock("markstream-react", () => ({
	default: ({ content }: { content: string }) => <div data-testid="mock-md">{content}</div>,
}));

function installMockPi(overrides: Record<string, unknown> = {}) {
	const pi = {
		getTranslationModel: vi.fn(async () => null),
		setTranslationModel: vi.fn(async (ref: string | null) => ref),
		translateLiteratureSelection: vi.fn(async (input: { text: string }) => ({
			translation: `中译：${input.text}`,
			terms: [],
			modelUsed: "deepseek/deepseek-chat",
		})),
		previewFile: vi.fn(async (filePath: string) => ({
			kind: "text",
			path: filePath,
			name: filePath.split("/").pop() ?? "paper.md",
			size: 240,
			mimeType: "text/markdown",
			text: "# Introduction\n\nFirst paragraph about insect genomics.\n\nSecond paragraph about chromatin states.",
		})),
		pickPath: vi.fn(async () => "/papers/sample.md"),
		memoryCreate: vi.fn(async () => ({ ref: { kind: "file", file: "mem-1" } })),
		createSession: vi.fn(async (input: { cwd: string }) => ({
			sessionId: "s-p2a-1",
			cwd: input.cwd,
			active: true,
			messageCount: 0,
			createdAt: Date.now(),
			botId: "literature",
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
	clearInlineTranslationCache();
	clearCoverThumbCacheForTest();
	Element.prototype.scrollIntoView = vi.fn(async () => undefined);
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: "/workspace/bio", models: [], sessions: [] });
	useUiStore.setState({ view: "literature", literatureTarget: null });
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("T839b Mark #15 topbar tools, Morandi annotations, 译/全 linkage & 1:1 hover sync", () => {
	it("supports Morandi palette, underline thickness, text note persistence, and inline vs sidebar placement", async () => {
		installMockPi();
		act(() => {
			useUiStore.getState().openLiteratureReader({ path: "/papers/insect-2025.md", title: "Insect Paper" });
		});
		render(<LiteratureView />);
		await waitFor(() => expect(screen.getByTestId("lit-md-canvas")).toBeTruthy());

		fireEvent.click(screen.getByTestId("lit-tool-annotate"));
		expect(screen.getByTestId("lit-annotate-popover")).toBeTruthy();
		fireEvent.click(screen.getByTestId("lit-mark-mode-underline"));
		fireEvent.click(screen.getByTestId("lit-ul-width-3"));
		expect(screen.getByTestId("lit-ul-width-3").getAttribute("aria-pressed")).toBe("true");
		fireEvent.click(screen.getByTestId("lit-morandi-swatch-rose"));
		expect(screen.getByTestId("lit-morandi-swatch-rose").getAttribute("aria-pressed")).toBe("true");

		fireEvent.click(screen.getByTestId("lit-mark-mode-text"));
		fireEvent.change(screen.getByTestId("lit-text-note-input"), { target: { value: "关键染色质调控机制" } });
		fireEvent.click(screen.getByTestId("lit-text-note-submit"));
		expect(screen.getByTestId("lit-annotation-text").textContent).toContain("关键染色质调控机制");
		const storedAnn = JSON.parse(localStorage.getItem("drone:v2:lit:annotations") ?? "{}");
		expect(storedAnn["/papers/insect-2025.md"]).toHaveLength(1);

		// Toggle 译 off -> hides bottom translation notes panel
		expect(screen.getByTestId("lit-side-notes")).toBeTruthy();
		fireEvent.click(screen.getByTestId("lit-tool-translate"));
		expect(screen.queryByTestId("lit-side-notes")).toBeNull();
		// Toggle 译 back on -> restores bottom translation notes panel
		fireEvent.click(screen.getByTestId("lit-tool-translate"));
		expect(screen.getByTestId("lit-side-notes")).toBeTruthy();

		// Switch placement to inline beside source
		fireEvent.click(screen.getByTestId("lit-tool-translate-menu"));
		fireEvent.click(screen.getByTestId("lit-translate-placement-inline"));
		expect(localStorage.getItem("drone.v2.lit.translationPlacement")).toBe("inline");
	});
});

describe("T839b Mark #15 — 1:1 parallel hover sync & PDF ghosting prevention", () => {
	it("opens 1:1 parallel view on 全 click, expands outline, hides bottom notes, and syncs hover both ways", async () => {
		installMockPi();
		act(() => {
			useUiStore.getState().openLiteratureReader({ path: "/papers/insect-2025.md", title: "Insect Paper" });
		});
		render(<LiteratureView />);
		await waitFor(() => expect(screen.getByTestId("lit-md-canvas")).toBeTruthy());

		fireEvent.click(screen.getByTestId("lit-tool-parallel"));
		await waitFor(() => expect(screen.getByTestId("lit-parallel-view")).toBeTruthy());
		expect(screen.queryByTestId("lit-side-notes")).toBeNull();
		expect(screen.getByTestId("lit-outline-mode-sections").getAttribute("aria-pressed")).toBe("true");

		await waitFor(() =>
			expect(screen.getByTestId("lit-parallel-tgt-1").textContent).toContain(
				"中译：First paragraph about insect genomics.",
			),
		);

		// Hover left block 1 -> both left and right block 1 light up
		fireEvent.mouseEnter(screen.getByTestId("lit-parallel-src-1"));
		expect(screen.getByTestId("lit-parallel-src-1").dataset.syncedHover).toBe("true");
		expect(screen.getByTestId("lit-parallel-tgt-1").dataset.syncedHover).toBe("true");
		expect(screen.getByTestId("lit-parallel-tgt-2").dataset.syncedHover).toBe("false");
		fireEvent.mouseLeave(screen.getByTestId("lit-parallel-src-1"));
		expect(screen.getByTestId("lit-parallel-tgt-1").dataset.syncedHover).toBe("false");

		// Hover right block 2 -> both left and right block 2 light up
		fireEvent.mouseEnter(screen.getByTestId("lit-parallel-tgt-2"));
		expect(screen.getByTestId("lit-parallel-src-2").dataset.syncedHover).toBe("true");
		expect(screen.getByTestId("lit-parallel-tgt-2").dataset.syncedHover).toBe("true");
	});
});

describe("T839b Mark #15 — PDF ghosting prevention", () => {
	it("cancels and awaits previous RenderTask before drawing next page to prevent PDF ghosting", async () => {
		let resolveFirst!: () => void;
		const cancelFirst = vi.fn(() => {
			resolveFirst();
		});
		const clearRect = vi.fn();
		const setTransform = vi.fn();
		const canvas = document.createElement("canvas");
		vi.spyOn(canvas, "getContext").mockReturnValue({
			clearRect,
			setTransform,
		} as unknown as CanvasRenderingContext2D);
		const canvasRef = { current: canvas };

		const renderOrder: string[] = [];
		const mockPdf = {
			numPages: 5,
			getPage: vi.fn(async (p: number) => ({
				getViewport: () => ({ width: 400, height: 600, scale: 1, transform: [1, 0, 0, 1, 0, 0] }),
				getTextContent: async () => ({
					items: [{ str: `Page ${p} text`, transform: [12, 0, 0, 12, 10, 40], width: 60 }],
				}),
				render: () => {
					renderOrder.push(`start-${p}`);
					if (p === 1) {
						return {
							cancel: cancelFirst,
							promise: new Promise<void>((r) => {
								resolveFirst = () => {
									renderOrder.push("end-1");
									r();
								};
							}),
						} as unknown as RenderTask;
					}
					return {
						cancel: vi.fn(),
						promise: Promise.resolve().then(() => {
							renderOrder.push(`end-${p}`);
						}),
					} as unknown as RenderTask;
				},
			})),
		} as unknown as PDFDocumentProxy;

		const { result, rerender } = renderHook(
			({ page }) =>
				useGhostFreePdfRender({
					pdf: mockPdf,
					page,
					scale: 1,
					fitWidth: false,
					canvasRef,
					computeFitScale: () => 1,
					onBaseWidth: vi.fn(),
					onScaleSync: vi.fn(),
					onError: vi.fn(),
				}),
			{ initialProps: { page: 1 } },
		);

		await waitFor(() => expect(renderOrder).toContain("start-1"));
		rerender({ page: 3 });

		await waitFor(() => expect(result.current.spans[0]?.str).toBe("Page 3 text"));
		expect(cancelFirst).toHaveBeenCalled();
		expect(clearRect).toHaveBeenCalled();
		expect(renderOrder.indexOf("end-1")).toBeLessThan(renderOrder.indexOf("start-3"));
	});
});

describe("T839b Mark #16 bookshelf categories & 1:1.38 covers", () => {
	it("infers journal/book/software/review categories, filters, cycles overrides, and renders covers", () => {
		const now = Date.now();
		localStorage.setItem(
			"drone:v2:lit:recent",
			JSON.stringify([
				{
					path: "/papers/Insect-Science-2025.pdf",
					title: "Insect Science 2025 Genome",
					ext: "PDF",
					lastOpenedAt: now - 1000,
					lastPage: 2,
					totalPages: 12,
				},
				{
					path: "/papers/seurat-vignette-manual.pdf",
					title: "Seurat Software Vignette Manual",
					ext: "PDF",
					lastOpenedAt: now - 2000,
					totalPages: 24,
				},
				{
					path: "/papers/entomology-handbook.pdf",
					title: "Insect Ecology Monograph",
					ext: "PDF",
					lastOpenedAt: now - 3000,
					totalPages: 210,
				},
				{
					path: "/papers/spatial-review.md",
					title: "Spatial Transcriptomics Review",
					ext: "MD",
					lastOpenedAt: now - 4000,
				},
			]),
		);

		expect(
			inferLiteratureCategory({
				path: "/papers/seurat-vignette-manual.pdf",
				title: "Seurat Software Vignette Manual",
				ext: "PDF",
				source: "recent",
				trailCount: 0,
			}),
		).toBe("software");

		installMockPi({ previewFile: vi.fn(async () => ({ kind: "binary", data: "" })) });
		render(<LiteratureView />);
		expect(screen.getAllByTestId("lit-shelf-card")).toHaveLength(4);
		expect(screen.getAllByTestId("lit-shelf-cover")).toHaveLength(4);

		fireEvent.click(screen.getByTestId("lit-shelf-filter-software"));
		expect(screen.getAllByTestId("lit-shelf-card")).toHaveLength(1);
		expect(screen.getByTestId("lit-shelf-card").textContent).toContain("Seurat");

		fireEvent.click(screen.getByTestId("lit-shelf-filter-book"));
		expect(screen.getAllByTestId("lit-shelf-card")).toHaveLength(1);
		expect(screen.getByTestId("lit-shelf-card").textContent).toContain("Monograph");

		// Manual category switch persists to localStorage
		fireEvent.click(screen.getByTestId("lit-shelf-filter-all"));
		const firstBadge = screen.getAllByTestId("lit-shelf-category-badge")[0] as HTMLElement;
		fireEvent.click(firstBadge);
		const savedCats = JSON.parse(localStorage.getItem("drone:v2:lit:categories") ?? "{}");
		expect(savedCats["/papers/Insect-Science-2025.pdf"]).toBe("book");
	});
});
