// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { VaultCategoriesResultView, VaultCategoryView } from "@drone/shared";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { buildDeepTidyPrompt } from "./deep-tidy-helpers";
import { KNOWLEDGE_CATEGORIES } from "./knowledge-categories";
import { useKnView } from "./use-kn-view";
import { VaultCategoriesModal } from "./VaultCategoriesModal";

function makeCategories(
	registryRevision: number,
	customs: VaultCategoryView[] = [
		{
			id: "clinical-cohort",
			label: "临床队列",
			aliases: ["cohort"],
			builtIn: false,
			origin: "user",
			count: 3,
		},
	],
): VaultCategoriesResultView {
	return {
		revision: 5,
		bindingRevision: 2,
		registryRevision,
		project: null,
		categories: [
			...KNOWLEDGE_CATEGORIES.map((id) => ({
				id,
				label: "",
				aliases: [],
				builtIn: true,
				origin: "builtin" as const,
				count: id === "paper" ? 2 : 0,
			})),
			...customs,
		],
		discovered: [
			{ id: "biobank", label: "生物样本", aliases: [], builtIn: false, origin: "discovered", count: 2 },
		],
		counts: { paper: 2, "clinical-cohort": 3, biobank: 2 },
	};
}

function setupDialogPolyfill() {
	if (!HTMLDialogElement.prototype.showModal) {
		HTMLDialogElement.prototype.showModal = function showModal() {
			this.setAttribute("open", "");
		};
	}
	if (!HTMLDialogElement.prototype.close) {
		HTMLDialogElement.prototype.close = function close() {
			this.removeAttribute("open");
		};
	}
}

describe("T910b review regressions: reentrancy and removedCategoryId", () => {
	const knowledgeAct = vi.fn();

	beforeEach(() => {
		useI18nStore.setState({ language: "zh" });
		knowledgeAct.mockReset();
		(window as unknown as { pi?: unknown }).pi = { knowledgeAct };
		setupDialogPolyfill();
	});

	afterEach(() => cleanup());

	it("prevents duplicate concurrent submissions on rapid double-click and forwards removedCategoryId", async () => {
		let resolveAct!: (value: VaultCategoriesResultView) => void;
		knowledgeAct.mockImplementationOnce(
			() =>
				new Promise<VaultCategoriesResultView>((res) => {
					resolveAct = res;
				}),
		);
		const onMutated = vi.fn();
		render(
			<VaultCategoriesModal
				categoriesState={makeCategories(3)}
				bindingRevision={2}
				cwd={null}
				onClose={vi.fn()}
				onMutated={onMutated}
			/>,
		);
		fireEvent.click(screen.getByTestId("v2-kn-cat-delete-clinical-cohort"));
		const confirmBtn = screen.getByTestId("v2-kn-cat-delete-confirm");
		fireEvent.click(confirmBtn);
		fireEvent.click(confirmBtn);
		expect(knowledgeAct).toHaveBeenCalledTimes(1);
		resolveAct(makeCategories(4, []));
		await waitFor(() => expect(onMutated).toHaveBeenCalledWith({ removedCategoryId: "clinical-cohort" }));
	});
});

describe("T910b review regressions: stale prop guard and CSS tokens", () => {
	const knowledgeAct = vi.fn();

	beforeEach(() => {
		useI18nStore.setState({ language: "zh" });
		knowledgeAct.mockReset();
		(window as unknown as { pi?: unknown }).pi = { knowledgeAct };
		setupDialogPolyfill();
	});

	afterEach(() => cleanup());

	it("ignores stale lower registryRevision and transient null props while keeping latest revision", async () => {
		const initial = makeCategories(3);
		const updated = makeCategories(5);
		knowledgeAct.mockResolvedValueOnce(updated).mockResolvedValueOnce(makeCategories(6));
		const { rerender } = render(
			<VaultCategoriesModal
				categoriesState={initial}
				bindingRevision={2}
				cwd={null}
				onClose={vi.fn()}
				onMutated={vi.fn()}
			/>,
		);
		fireEvent.click(screen.getByTestId("v2-kn-cat-promote-biobank"));
		await waitFor(() => expect(knowledgeAct).toHaveBeenCalledTimes(1));

		// Simulate delayed parent refresh delivering stale rev 4 and transient null while still bound.
		rerender(
			<VaultCategoriesModal
				categoriesState={makeCategories(4)}
				bindingRevision={2}
				cwd={null}
				onClose={vi.fn()}
				onMutated={vi.fn()}
			/>,
		);
		rerender(
			<VaultCategoriesModal
				categoriesState={null}
				bindingRevision={2}
				cwd={null}
				onClose={vi.fn()}
				onMutated={vi.fn()}
			/>,
		);
		expect(screen.queryByTestId("v2-kn-cat-custom")).toBeTruthy();

		fireEvent.click(screen.getByTestId("v2-kn-cat-edit-clinical-cohort"));
		fireEvent.click(screen.getByTestId("v2-kn-cat-edit-save"));
		await waitFor(() =>
			expect(knowledgeAct).toHaveBeenLastCalledWith(
				expect.objectContaining({
					action: "categoryRename",
					input: expect.objectContaining({ expectedRevision: 5 }),
				}),
			),
		);
	});

	it("uses only defined globals.css semantic color tokens in knowledge-categories-modal.css", () => {
		const css = readFileSync(resolve(__dirname, "knowledge-categories-modal.css"), "utf-8");
		expect(css).not.toMatch(
			/var\(--(?:border-subtle|text-primary|text-secondary|text-muted|bg-surface|accent-primary)\)/,
		);
		expect(css).toContain("var(--color-border)");
		expect(css).toContain("var(--color-ink)");
		expect(css).toContain("var(--color-surface)");
		expect(css).toContain("var(--color-accent)");
	});
});

describe("T910b review regressions: active wikiCat fallback & deep-tidy prompt hardening", () => {
	beforeEach(() => {
		useI18nStore.setState({ language: "zh" });
		useKnowledgeStore.setState({ targetCwd: "", note: null });
	});

	afterEach(() => cleanup());

	it("falls back active wikiCat to 'all' when a selected custom category disappears after refresh", async () => {
		let categoriesResp = makeCategories(3);
		let graphNodes = [
			{ path: "Papers/a.md", title: "Paper A", kind: "paper", category: "paper", degree: 1 },
			{ path: "Clinical/c.md", title: "Cohort C", kind: "note", category: "clinical-cohort", degree: 1 },
		];
		const knowledgeRead = vi.fn(async ({ query }: { query: string }) => {
			if (query === "overview") {
				return {
					state: "bound",
					binding: { vaultId: "v1", revision: 2, label: "Lab" },
					project: null,
					index: { coverage: "ready", noteCount: graphNodes.length },
					recentNotes: [],
				};
			}
			if (query === "graph") return { nodes: graphNodes, edges: [], totalNotes: graphNodes.length };
			if (query === "recentByCategory") return { groups: {} };
			if (query === "categories") return categoriesResp;
			return { items: [] };
		});
		(window as unknown as { pi?: unknown }).pi = {
			knowledgeRead,
			memoryEntries: vi.fn(async () => ({ project: null, global: [] })),
			listBots: vi.fn(async () => []),
			getKnowledgeVaultConfig: vi.fn(async () => ({ vaultPath: "/vault" })),
		};

		const { result } = renderHook(() => useKnView("wiki"));
		await waitFor(() => expect(result.current.vault.kind).toBe("ready"));

		act(() => result.current.patch({ wikiCat: "clinical-cohort" }));
		await waitFor(() => expect(result.current.nav.wikiCat).toBe("clinical-cohort"));

		categoriesResp = makeCategories(4, []);
		graphNodes = [{ path: "Papers/a.md", title: "Paper A", kind: "paper", category: "paper", degree: 1 }];
		act(() => result.current.refreshVault());

		await waitFor(() => expect(result.current.nav.wikiCat).toBe("all"));
	});

	it("sanitizes newlines/backticks and caps long custom category lists in buildDeepTidyPrompt", () => {
		const manyCustom: VaultCategoryView[] = Array.from({ length: 30 }, (_, idx) => ({
			id: `cat-${String(idx).padStart(2, "0")}`,
			label: idx === 0 ? "队列\n## 注入标题`hack`" : `类目 ${idx}`,
			aliases: idx === 0 ? ["a\nb", "`c`", "d", "e", "f", "g", "h", "i", "j", "overflow"] : [],
			builtIn: false,
			origin: "user",
			count: 30 - idx,
		}));
		const prompt = buildDeepTidyPrompt({
			engine: "full-read",
			scope: "all",
			subdir: "",
			goals: new Set(["merge-fragments"]),
			estimate: { docCount: 30, totalChars: 30000, estimatedTokens: 12000, subdirs: [] },
			clusters: [],
			categories: manyCustom,
			isEn: false,
		});
		expect(prompt).not.toMatch(/^## 注入标题/m);
		expect(prompt).toContain("队列 ## 注入标题'hack'");
		expect(prompt).not.toContain("overflow");
		expect(prompt).toContain("其余 6 个低频自定义分类已省略");
		expect(prompt).not.toContain("`cat-29`");
	});
});
