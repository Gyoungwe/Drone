// @vitest-environment jsdom
import type { VaultCategoriesResultView } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { buildDeepTidyPrompt } from "./deep-tidy-helpers";
import { KNOWLEDGE_CATEGORIES } from "./knowledge-categories";
import type { WikiNode } from "./types";
import type { KnView } from "./use-kn-view";
import { VaultCategoriesModal } from "./VaultCategoriesModal";
import { WikiFilterBar, WikiGroupedDirectory } from "./WikiCategorySidebar";

function makeCategoriesState(): VaultCategoriesResultView {
	return {
		revision: 5,
		bindingRevision: 2,
		registryRevision: 3,
		project: null,
		categories: [
			...KNOWLEDGE_CATEGORIES.map((id) => ({
				id,
				label: "",
				aliases: id === "paper" ? ["literature"] : [],
				builtIn: true,
				origin: "builtin" as const,
				count: id === "paper" ? 4 : 0,
			})),
			{
				id: "clinical-cohort",
				label: "临床队列",
				aliases: ["cohort"],
				builtIn: false,
				origin: "user" as const,
				count: 6,
			},
		],
		discovered: [
			{
				id: "biobank",
				label: "生物样本",
				aliases: [],
				builtIn: false,
				origin: "discovered" as const,
				count: 2,
			},
		],
		counts: { paper: 4, "clinical-cohort": 6, biobank: 2 },
	};
}

function makeNode(id: string, category: string): WikiNode {
	return {
		id,
		slug: id,
		kind: "note",
		category,
		tier: "satellite",
		tone: "ok",
		x: 0,
		y: 0,
		summary: id,
		relatedIds: [],
		docIds: [],
		memoryIds: [],
		solidified: false,
	};
}

function mockView(nodes: WikiNode[], categoriesState: VaultCategoriesResultView): KnView {
	return {
		data: { docs: [], nodes, edges: [], memories: [] },
		nav: {
			layer: "wiki",
			subView: "index",
			kbCat: "all",
			wikiCat: "all",
			wikiTag: "",
			wikiExpandAll: false,
			query: "",
			selectedDocId: null,
			readingDocId: null,
			selectedWikiId: null,
			selectedMemoryKey: null,
			linkMode: false,
			physicsOn: true,
			streaming: false,
		},
		patch: vi.fn(),
		derived: {
			docs: [],
			filteredNodes: nodes,
			visibleNodes: nodes,
			readingDoc: undefined,
			selectedDoc: undefined,
			selectedWiki: undefined,
		},
		vault: { kind: "ready", label: "Lab", project: null, noteCount: nodes.length, vaultRoot: "/vault" },
		categoriesState,
		bindingRevision: 2,
		actions: { focusWiki: vi.fn(), deleteVaultFile: vi.fn() },
		setVaultModal: vi.fn(),
	} as unknown as KnView;
}

function setupModalEnv(knowledgeAct: ReturnType<typeof vi.fn>) {
	useI18nStore.setState({ language: "zh" });
	knowledgeAct.mockReset();
	(window as unknown as { pi?: unknown }).pi = { knowledgeAct };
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

describe("T910b dynamic filter bar and deep-tidy prompt", () => {
	beforeEach(() => useI18nStore.setState({ language: "zh" }));
	afterEach(() => cleanup());

	it("renders built-in, custom, and discovered categories in filter bar and grouped directory", () => {
		const cats = makeCategoriesState();
		const nodes = [
			makeNode("Papers/a.md", "paper"),
			makeNode("Clinical/c1.md", "clinical-cohort"),
			makeNode("Biobank/b1.md", "biobank"),
		];
		const onManage = vi.fn();
		render(
			<>
				<WikiFilterBar view={mockView(nodes, cats)} onManageCategories={onManage} />
				<WikiGroupedDirectory view={mockView(nodes, cats)} />
			</>,
		);
		expect(screen.getByTestId("wiki-filter-bar").textContent).toContain("临床队列");
		expect(screen.getByTestId("wiki-filter-bar").textContent).toContain("生物样本 · 发现");
		expect(screen.getByTestId("wiki-grouped-directory").textContent).toContain("临床队列");
		expect(screen.getByTestId("wiki-grouped-directory").textContent).toContain("生物样本");
		fireEvent.click(screen.getByTestId("wiki-manage-categories-btn"));
		expect(onManage).toHaveBeenCalledTimes(1);
	});

	it("injects current category taxonomy and anti-fragmentation rules into buildDeepTidyPrompt", () => {
		const prompt = buildDeepTidyPrompt({
			engine: "jev-cluster",
			scope: "all",
			subdir: "",
			goals: new Set(["merge-fragments"]),
			estimate: { docCount: 12, totalChars: 12000, estimatedTokens: 5000, subdirs: ["Wiki"] },
			clusters: [{ topic: "Wiki", docs: [{ id: "Wiki/a.md", title: "A" }], duplicateRisk: false }],
			categories: makeCategoriesState().categories,
			isEn: false,
		});
		expect(prompt).toContain("## 当前知识库分类体系");
		expect(prompt).toContain("`clinical-cohort` (临床队列) [aliases: cohort]");
		expect(prompt).toContain('knowledge_manage_categories(action="create")');
		expect(prompt).toContain("至少 2 篇以上");
		expect(prompt).toContain("严禁为单篇笔记随意创建新分类");
	});
});

describe("T910b VaultCategoriesModal CRUD and collision", () => {
	const knowledgeAct = vi.fn();
	beforeEach(() => setupModalEnv(knowledgeAct));
	afterEach(() => cleanup());

	it("creates category and renders backend collision error banner", async () => {
		const initial = makeCategoriesState();
		const onMutated = vi.fn();
		knowledgeAct
			.mockResolvedValueOnce({ ...initial, registryRevision: 4 })
			.mockRejectedValueOnce(new Error('token "论文" matches built-in category "paper"'));
		render(
			<VaultCategoriesModal
				categoriesState={initial}
				bindingRevision={2}
				cwd="/work/proj"
				onClose={vi.fn()}
				onMutated={onMutated}
			/>,
		);
		fireEvent.change(screen.getByTestId("v2-kn-cat-create-name"), { target: { value: "实验方案" } });
		fireEvent.change(screen.getByTestId("v2-kn-cat-create-aliases"), { target: { value: "sop, lab" } });
		fireEvent.click(screen.getByTestId("v2-kn-cat-create-submit"));
		await waitFor(() =>
			expect(knowledgeAct).toHaveBeenCalledWith({
				action: "categoryCreate",
				input: { revision: 2, expectedRevision: 3, label: "实验方案", aliases: ["sop", "lab"] },
				cwd: "/work/proj",
			}),
		);
		fireEvent.change(screen.getByTestId("v2-kn-cat-create-name"), { target: { value: "论文" } });
		fireEvent.click(screen.getByTestId("v2-kn-cat-create-submit"));
		await waitFor(() =>
			expect(screen.getByTestId("v2-kn-cat-error").textContent).toContain(
				'matches built-in category "paper"',
			),
		);
		expect(onMutated).toHaveBeenCalledTimes(1);
	});
});

describe("T910b VaultCategoriesModal promote, rename, and delete", () => {
	const knowledgeAct = vi.fn();
	beforeEach(() => setupModalEnv(knowledgeAct));
	afterEach(() => cleanup());

	it("promotes discovered, renames custom, and deletes custom while protecting built-ins", async () => {
		const initial = makeCategoriesState();
		knowledgeAct
			.mockResolvedValueOnce({ ...initial, registryRevision: 4, discovered: [] })
			.mockResolvedValueOnce({ ...initial, registryRevision: 5 })
			.mockResolvedValueOnce({ ...initial, registryRevision: 6 });
		render(
			<VaultCategoriesModal
				categoriesState={initial}
				bindingRevision={2}
				cwd={null}
				onClose={vi.fn()}
				onMutated={vi.fn()}
			/>,
		);
		fireEvent.click(screen.getByTestId("v2-kn-cat-promote-biobank"));
		await waitFor(() =>
			expect(knowledgeAct).toHaveBeenCalledWith(
				expect.objectContaining({
					action: "categoryPromote",
					input: expect.objectContaining({ id: "biobank", label: "生物样本" }),
				}),
			),
		);
		fireEvent.click(screen.getByTestId("v2-kn-cat-edit-clinical-cohort"));
		fireEvent.change(screen.getByTestId("v2-kn-cat-edit-label"), { target: { value: "临床队列研究" } });
		fireEvent.click(screen.getByTestId("v2-kn-cat-edit-save"));
		await waitFor(() =>
			expect(knowledgeAct).toHaveBeenCalledWith(
				expect.objectContaining({
					action: "categoryRename",
					input: expect.objectContaining({ id: "clinical-cohort", label: "临床队列研究" }),
				}),
			),
		);
		expect(screen.queryByTestId("v2-kn-cat-delete-paper")).toBeNull();
		fireEvent.click(screen.getByTestId("v2-kn-cat-delete-clinical-cohort"));
		expect(knowledgeAct).toHaveBeenCalledTimes(2);
		expect(screen.getByTestId("v2-kn-cat-delete-panel")).toBeTruthy();
		fireEvent.click(screen.getByTestId("v2-kn-cat-delete-confirm"));
		await waitFor(() =>
			expect(knowledgeAct).toHaveBeenCalledWith(
				expect.objectContaining({
					action: "categoryDelete",
					input: expect.objectContaining({ id: "clinical-cohort" }),
				}),
			),
		);
	});
});

describe("T910b VaultCategoriesModal merge rewriteNotes toggle", () => {
	const knowledgeAct = vi.fn();
	beforeEach(() => setupModalEnv(knowledgeAct));
	afterEach(() => cleanup());

	it("defaults merge rewriteNotes to false and sends true when explicitly checked", async () => {
		const initial = makeCategoriesState();
		knowledgeAct
			.mockResolvedValueOnce({ ...initial, registryRevision: 4 })
			.mockResolvedValueOnce({ ...initial, registryRevision: 5, rewritten: 6, skipped: 0 });
		render(
			<VaultCategoriesModal
				categoriesState={initial}
				bindingRevision={2}
				cwd={null}
				onClose={vi.fn()}
				onMutated={vi.fn()}
			/>,
		);
		fireEvent.click(screen.getByTestId("v2-kn-cat-merge-clinical-cohort"));
		expect((screen.getByTestId("v2-kn-cat-merge-rewrite") as HTMLInputElement).checked).toBe(false);
		fireEvent.click(screen.getByTestId("v2-kn-cat-merge-confirm"));
		await waitFor(() =>
			expect(knowledgeAct).toHaveBeenCalledWith({
				action: "categoryMerge",
				input: {
					revision: 2,
					expectedRevision: 3,
					sourceId: "clinical-cohort",
					targetId: "wiki",
					rewriteNotes: false,
				},
			}),
		);
		fireEvent.click(screen.getByTestId("v2-kn-cat-merge-clinical-cohort"));
		fireEvent.click(screen.getByTestId("v2-kn-cat-merge-rewrite"));
		expect(screen.getByTestId("v2-kn-cat-merge-rewrite-warn")).toBeTruthy();
		fireEvent.click(screen.getByTestId("v2-kn-cat-merge-confirm"));
		await waitFor(() =>
			expect(knowledgeAct).toHaveBeenCalledWith({
				action: "categoryMerge",
				input: {
					revision: 2,
					expectedRevision: 4,
					sourceId: "clinical-cohort",
					targetId: "wiki",
					rewriteNotes: true,
				},
			}),
		);
		expect(screen.getByTestId("v2-kn-cat-notice").textContent).toContain("6");
	});
});
