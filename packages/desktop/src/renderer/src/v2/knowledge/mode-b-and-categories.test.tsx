// @vitest-environment jsdom
import type { KnowledgeModeBApplyResultView, KnowledgeModeBPlanView } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { buildWikiFilterOrder, classifyWikiNode, KNOWLEDGE_CATEGORIES } from "./knowledge-categories";
import { ModeBMigrationTab } from "./ModeBMigrationTab";
import type { WikiNode } from "./types";
import type { KnView } from "./use-kn-view";
import { WikiFilterBar, WikiGroupedDirectory } from "./WikiCategorySidebar";

const SAMPLE_PLAN: KnowledgeModeBPlanView = {
	schema: "knowledge-mode-b/1",
	planId: "plan-mode-b-1",
	sourceVaultRoot: "/Users/test/Obsidian Vault",
	targetVaultRoot: "/Users/test/Clean Vault",
	projectSlugs: {
		"10.10 水陆梯度其他昆虫": "aquatic-terrestrial-gradient-other-insects",
		"10.14 基因家族run5": "gene-family-run5",
	},
	projectDisplayNames: {
		"aquatic-terrestrial-gradient-other-insects": "10.10 水陆梯度其他昆虫",
		"gene-family-run5": "10.14 基因家族run5",
	},
	items: [
		{ sourceRelPath: "wiki/TOX.md", targetRelPath: "Wiki/TOX.md", kind: "markdown", sizeBytes: 1200 },
		{
			sourceRelPath: "wiki/research-map.canvas",
			targetRelPath: "Wiki/research-map.canvas",
			kind: "canvas",
			sizeBytes: 2400,
		},
		{
			sourceRelPath: "10-Projects/10.14 基因家族run5/fig1.png",
			targetRelPath: "Projects/gene-family-run5/assets/fig1.png",
			kind: "attachment",
			sizeBytes: 50000,
		},
	],
	dirMap: { wiki: ["Wiki"] },
	computeRuns: [
		{
			projectSlug: "gene-family-run5",
			runId: "run5",
			sourceRelPath: "10-Projects/10.14 基因家族run5/run5",
			targetNotePath: "Projects/gene-family-run5/Runs/run5.md",
			totalFiles: 420,
		},
	],
	externalSources: [{ name: "scripts", sourceRelPath: "scripts", reason: "external-tool", entryCount: 18 }],
	aiClassifyCandidates: [{ path: "Inbox/loose.md", title: "Loose", excerpt300: "Draft note body" }],
	skippedSummary: {
		computeDirs: 1,
		externalToolDirs: 1,
		nonWhitelistedFiles: 12,
		oversizedTables: 2,
		oversizedPdfs: 0,
	},
};

const SAMPLE_APPLY_RESULT: KnowledgeModeBApplyResultView = {
	batchId: "batch-modeb-001",
	planId: "plan-mode-b-1",
	targetVaultRoot: "/Users/test/Clean Vault",
	copiedMarkdown: 1,
	copiedCanvas: 1,
	copiedAttachments: 1,
	generatedRuns: 1,
	generatedIndexes: 4,
	canvasResults: [
		{
			path: "wiki/research-map.canvas",
			changed: true,
			stats: {
				totalNodes: 17,
				totalFileNodes: 17,
				relinked: 16,
				unchanged: 1,
				externalLink: 0,
				unresolved: 0,
			},
			diff: '- "file": "wiki/TOX.md"\n+ "file": "Wiki/TOX.md"',
		},
	],
	dataviewSummary: {
		dqlBlocks: 2,
		dataviewJsBlocks: 1,
		dqlRewrites: [
			{
				path: "Home.md",
				line: 24,
				oldPath: "10-Projects",
				newTargets: ["Projects/aquatic-terrestrial-gradient-other-insects", "Projects/gene-family-run5"],
				replacement: '("Projects/aquatic-terrestrial-gradient-other-insects" OR "Projects/gene-family-run5")',
				kind: "dql-1toN",
				needsReview: true,
			},
		],
		manualReviewItems: [
			{
				path: "Inbox/dashboard.md",
				line: 88,
				kind: "dataviewjs",
				snippet: "dv.pages('\"10-Projects\"')",
				oldPaths: ["10-Projects"],
				suggestion: '("Projects/gene-family-run5")',
			},
		],
	},
	errors: [],
};

function makeNode(id: string, kind: string): WikiNode {
	return {
		id,
		slug: id,
		kind,
		category: classifyWikiNode({ kind, path: id }),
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

function makeMockView(nodes: WikiNode[], wikiCat: KnView["nav"]["wikiCat"] = "all"): KnView {
	const patch = vi.fn();
	return {
		data: { docs: [], nodes, edges: [], memories: [] },
		nav: {
			layer: "wiki",
			subView: "index",
			kbCat: "all",
			wikiCat,
			wikiTag: "",
			wikiExpandAll: false,
			query: "",
			selectedWikiId: "",
			hoveredWikiId: null,
			selectedDocId: null,
			readingDocId: null,
			highlight: true,
			comfort: false,
			readerZoom: 100,
			linkMode: false,
			physicsOn: true,
			streaming: false,
		},
		patch,
		derived: {
			docs: [],
			nodes,
			filteredNodes: nodes,
			hiddenGraphCount: 0,
			visibleIds: new Set(nodes.map((n) => n.id)),
			focusId: "",
			neighbors: new Set(),
			inspectedDoc: null,
			inspectedWiki: null,
			readingDoc: null,
		},
		vault: { kind: "ready", label: "Lab", noteCount: nodes.length, project: null },
		actions: { focusWiki: vi.fn(), deleteVaultFile: vi.fn() },
	} as unknown as KnView;
}

const ALL_10_NODES = () => [
	makeNode("Wiki/Concept.md", "concept"),
	makeNode("Library/Papers/P1.md", "paper"),
	makeNode("Library/Methods/M1.md", "protocol"),
	makeNode("Library/Tools/S1.md", "script"),
	makeNode("Library/Datasets/D1.md", "dataset"),
	makeNode("Projects/p1/I1.md", "idea"),
	makeNode("Projects/p1/C1.md", "claim"),
	makeNode("Projects/p1/Runs/R1.md", "run"),
	makeNode("Journal/2026-12-07.md", "journal"),
	makeNode("Inbox/New.md", "inbox"),
];

const EXPECTED_ZH_TAB_ORDER = [
	"全部",
	"综述与概念",
	"文献",
	"方法与流程",
	"工具与脚本",
	"数据集",
	"灵感与假设",
	"课题笔记",
	"计算批次",
	"日记与周报",
	"待整理",
];

describe("T863 Unified 10-category WikiCategorySidebar", () => {
	beforeEach(() => {
		useI18nStore.setState({ language: "zh" });
	});
	afterEach(() => {
		cleanup();
	});

	it("maps all 10 drone-note/1 categories without dumping concept/entity/dataset/run into other", () => {
		expect(KNOWLEDGE_CATEGORIES).toEqual([
			"wiki",
			"paper",
			"method",
			"software",
			"dataset",
			"idea",
			"project",
			"run",
			"journal",
			"inbox",
		]);
		expect(classifyWikiNode({ kind: "concept", path: "notes/a.md" })).toBe("wiki");
		expect(classifyWikiNode({ kind: "entity", path: "notes/b.md" })).toBe("wiki");
		expect(classifyWikiNode({ kind: "protocol", path: "notes/c.md" })).toBe("method");
		expect(classifyWikiNode({ kind: "script", path: "notes/d.md" })).toBe("software");
		expect(classifyWikiNode({ kind: "dataset", path: "Library/Datasets/d1.md" })).toBe("dataset");
		expect(classifyWikiNode({ kind: "run", path: "Projects/p1/Runs/run5.md" })).toBe("run");
		expect(classifyWikiNode({ kind: "idea", path: "Projects/p1/i1.md" })).toBe("idea");
		expect(classifyWikiNode({ kind: "claim", path: "Projects/p1/c1.md" })).toBe("project");
		expect(classifyWikiNode({ kind: "journal", path: "Journal/2026-12-07.md" })).toBe("journal");
		expect(classifyWikiNode({ kind: "inbox", path: "Inbox/triage.md" })).toBe("inbox");
		expect(classifyWikiNode({ kind: "unknown-legacy", path: "misc/foo.md" })).toBe("other");
	});

	it("orders All first followed strictly by KNOWLEDGE_CATEGORIES, hides other when 0, and filters on click", () => {
		expect(buildWikiFilterOrder(0)).toEqual(["all", ...KNOWLEDGE_CATEGORIES]);
		expect(buildWikiFilterOrder(2)).toEqual(["all", ...KNOWLEDGE_CATEGORIES, "other"]);
		const view = makeMockView(ALL_10_NODES());
		render(
			<>
				<WikiFilterBar view={view} />
				<WikiGroupedDirectory view={view} />
			</>,
		);
		const filterBar = screen.getByTestId("wiki-filter-bar");
		const labels = Array.from(filterBar.querySelectorAll("button"))
			.map((el) => el.querySelector("span")?.textContent?.trim() ?? "")
			.filter((label) => label && !label.startsWith("#"));
		expect(labels).toEqual(EXPECTED_ZH_TAB_ORDER);
		expect(screen.queryByRole("button", { name: /^其他/ })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: /计算批次/ }));
		expect(view.patch).toHaveBeenCalledWith({ wikiCat: "run", wikiExpandAll: false });
	});
});

function installModeBPi() {
	const pi = {
		knowledgeAct: vi.fn(async ({ action }: { action: string }) => {
			if (action === "modeBPlan") return SAMPLE_PLAN;
			if (action === "modeBApply") return SAMPLE_APPLY_RESULT;
			if (action === "modeBUndo") return { batchId: "batch-modeb-001", removed: 7, missing: 0 };
			return { ok: true };
		}),
		saveKnowledgeVaultConfig: vi.fn(async (cfg: unknown) => cfg),
		pickDirectory: vi.fn(async () => "/Users/test/Clean Vault"),
	};
	Object.defineProperty(window, "pi", { value: pi, configurable: true, writable: true });
	return pi;
}

function setupModeBEnv() {
	if (typeof HTMLDialogElement !== "undefined") {
		HTMLDialogElement.prototype.showModal ??= function showModal() {
			this.setAttribute("open", "");
		};
		HTMLDialogElement.prototype.close ??= function close() {
			this.removeAttribute("open");
		};
	}
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: "/work/lab" } as never);
}

function fillAndPlanModeB() {
	fireEvent.change(screen.getByTestId("v2-kn-modeb-src-input"), {
		target: { value: "/Users/test/Obsidian Vault" },
	});
	fireEvent.change(screen.getByTestId("v2-kn-modeb-dst-input"), {
		target: { value: "/Users/test/Clean Vault" },
	});
	fireEvent.click(screen.getByTestId("v2-kn-modeb-plan-btn"));
}

describe("T863 Mode B Migration Wizard & History Undo", () => {
	beforeEach(setupModeBEnv);
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("plans dry-run, blocks apply while slug is dirty until replanned", async () => {
		const pi = installModeBPi();
		render(<ModeBMigrationTab cwd="/work/lab" onMutated={vi.fn()} />);
		fillAndPlanModeB();

		await waitFor(() => expect(screen.getByTestId("v2-kn-modeb-preview")).toBeTruthy());
		expect(screen.getByText("wiki/research-map.canvas")).toBeTruthy();
		expect(screen.getByText("待迁移重连")).toBeTruthy();

		fireEvent.change(screen.getByTestId("v2-kn-modeb-slug-10.10 水陆梯度其他昆虫"), {
			target: { value: "insects-gradient" },
		});
		expect(screen.getByTestId("v2-kn-modeb-stale-banner")).toBeTruthy();
		expect((screen.getByTestId("v2-kn-modeb-apply-btn") as HTMLButtonElement).disabled).toBe(true);

		fireEvent.click(screen.getByTestId("v2-kn-modeb-replan-btn"));
		await waitFor(() =>
			expect(pi.knowledgeAct).toHaveBeenCalledWith(
				expect.objectContaining({
					action: "modeBPlan",
					input: expect.objectContaining({
						slugOverrides: expect.objectContaining({ "10.10 水陆梯度其他昆虫": "insects-gradient" }),
					}),
				}),
			),
		);
	});

	it("renders real pi-knowledge canvasResults and dataviewSummary fields after apply", async () => {
		installModeBPi();
		render(<ModeBMigrationTab cwd="/work/lab" onMutated={vi.fn()} />);
		fillAndPlanModeB();
		await waitFor(() => expect(screen.getByTestId("v2-kn-modeb-preview")).toBeTruthy());

		fireEvent.click(screen.getByTestId("v2-kn-modeb-confirm-check"));
		fireEvent.click(screen.getByTestId("v2-kn-modeb-apply-btn"));
		await waitFor(() => expect(screen.getByTestId("v2-kn-modeb-result")).toBeTruthy());
		expect(screen.getByText(/已重连 16/)).toBeTruthy();
		expect(screen.getByText("Home.md:24")).toBeTruthy();
		expect(screen.getByText(/10-Projects →/)).toBeTruthy();
		expect(screen.getByText("Inbox/dashboard.md:88")).toBeTruthy();
		expect(screen.getByText(/原路径：10-Projects/)).toBeTruthy();
		expect(screen.getByText(/建议改写：/)).toBeTruthy();
	});
});

describe("T863 Mode B Apply Confirmation, Bind & Undo", () => {
	beforeEach(setupModeBEnv);
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("requires explicit confirmation before apply, binds new vault, and sends targetVaultRoot on modeBUndo", async () => {
		const pi = installModeBPi();
		render(<ModeBMigrationTab cwd="/work/lab" onMutated={vi.fn()} />);
		fillAndPlanModeB();
		await waitFor(() => expect(screen.getByTestId("v2-kn-modeb-preview")).toBeTruthy());

		const applyBtn = screen.getByTestId("v2-kn-modeb-apply-btn") as HTMLButtonElement;
		expect(applyBtn.disabled).toBe(true);
		fireEvent.click(screen.getByTestId("v2-kn-modeb-confirm-check"));
		expect(applyBtn.disabled).toBe(false);
		fireEvent.click(applyBtn);

		await waitFor(() => expect(screen.getByTestId("v2-kn-modeb-result")).toBeTruthy());
		fireEvent.click(screen.getByTestId("v2-kn-modeb-bind-new-btn"));
		await waitFor(() =>
			expect(pi.saveKnowledgeVaultConfig).toHaveBeenCalledWith(
				expect.objectContaining({ vault: "/Users/test/Clean Vault", enabled: true }),
			),
		);

		fireEvent.click(screen.getByTestId("v2-kn-modeb-undo-btn"));
		await waitFor(() =>
			expect(pi.knowledgeAct).toHaveBeenCalledWith(
				expect.objectContaining({
					action: "modeBUndo",
					input: { batchId: "batch-modeb-001", targetVaultRoot: "/Users/test/Clean Vault" },
				}),
			),
		);
	});
});
