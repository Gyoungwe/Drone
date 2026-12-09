// @vitest-environment jsdom
import type { MemoryEntryView } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSessionsStore } from "../../stores/sessions";
import { useToastsStore } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { KnowledgeVaultPanel } from "../skills/KnowledgeVaultPanel";
import { KnowledgeMemoryView } from "./KnowledgeMemoryView";
import { MEMORY_SORT_KEY, useMemorySort } from "./memory-sort";

const entry = (over: Partial<MemoryEntryView> & Pick<MemoryEntryView, "ref" | "title">): MemoryEntryView => ({
	layer: over.ref.layer,
	kind: over.ref.kind,
	description: "",
	body: "",
	type: "project",
	author: null,
	authorKind: "user",
	claim: "fact",
	legacy: false,
	reviewAs: "fact",
	externallyModified: false,
	userEdited: false,
	createdAt: 1_790_000_000_000,
	...over,
});

const PROJECT = entry({
	ref: { layer: "project", kind: "file", file: "qc.md" },
	title: "S07_Tumor 线粒体占比超阈值，已剔除",
	body: "mt_pct 24.8% > 15%",
	authorKind: "bot",
	author: "bot:review",
	botId: "review",
});
const NOTE = entry({
	ref: { layer: "project", kind: "observation", id: 7 },
	title: "跑过一次 DESeq2",
	claim: null,
	reviewAs: "judgment",
	authorKind: "system",
});
const GLOBAL = entry({
	ref: { layer: "global", kind: "file", file: "style.md" },
	title: "图表一律用无衬线字体",
	claim: "judgment",
});

const NOTE_A = { path: "Methods/QC.md", title: "QC 口径", kind: "method", updatedAt: 2 };
const NOTE_B = { path: "Papers/TOX.md", title: "TOX 综述", kind: "paper", updatedAt: 1 };
const VAULT: Record<string, (input?: { path?: string }) => unknown> = {
	overview: () => ({
		state: "bound",
		binding: { vaultId: "v", revision: 7, label: "Lab Vault" },
		project: "liver-hcc",
		index: { coverage: "ready", noteCount: 3 },
		recentNotes: [NOTE_A],
	}),
	graph: () => ({
		nodes: [
			{ path: NOTE_A.path, title: NOTE_A.title, kind: "method", degree: 2 },
			{ path: NOTE_B.path, title: NOTE_B.title, kind: "paper", degree: 1 },
			{ path: "Ideas/Niche.md", title: "生态位", kind: "idea", degree: 1 },
		],
		edges: [
			{ source: NOTE_A.path, target: NOTE_B.path },
			{ source: NOTE_A.path, target: "Ideas/Niche.md" },
		],
		totalNotes: 3,
	}),
	recentByCategory: () => ({ groups: { paper: [NOTE_B], method: [NOTE_A] } }),
	readNote: (input) => ({
		path: input?.path,
		missing: false,
		title: "QC 口径",
		kind: "method",
		text: "线粒体占比超过 15% 的样本剔除。",
		startLine: 1,
		endLine: 1,
		totalLines: 1,
		truncated: false,
	}),
};

function stubMemory() {
	const pi = {
		memoryEntries: vi.fn(async () => ({
			projectAvailable: true,
			project: [PROJECT, NOTE],
			global: [GLOBAL],
		})),
		listBots: vi.fn(async () => [{ id: "review", name: "review", avatar: "mantis" }]),
		memoryCreate: vi.fn(async () => ({
			ref: { layer: "global", kind: "file", file: "n.md" },
			revisionId: 41,
		})),
		memoryEdit: vi.fn(async () => ({ revisionId: 42 })),
		memoryDelete: vi.fn(async () => ({ removed: true })),
		memoryUndo: vi.fn(async () => ({})),
		memoryClearProject: vi.fn(async () => ({ cleared: 1 })),
		knowledgeRead: vi.fn(async ({ query, input }: { query: string; input?: { path?: string } }) =>
			VAULT[query]?.(input),
		),
	};
	vi.stubGlobal("pi", pi);
	return pi;
}

beforeEach(() => {
	useSessionsStore.setState({ cwd: "/work/liver-hcc" });
	useKnowledgeStore.setState({ targetCwd: "/work/liver-hcc", targetLayer: null });
	useI18nStore.setState({ language: "zh" });
	useToastsStore.setState({ toasts: [] });
	useMemorySort.setState({ mode: "groups" });
	vi.stubGlobal("requestAnimationFrame", () => 1);
	vi.stubGlobal("cancelAnimationFrame", () => undefined);
	stubMemory();
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const tab = (name: RegExp) => screen.getByRole("tab", { name });

describe("KnowledgeMemoryView (pi-knowledge read topic)", () => {
	it("draws the Wiki graph from the bound Vault, scoped to the current project", async () => {
		render(<KnowledgeMemoryView />);
		expect(screen.getByRole("heading", { name: "知识与记忆" })).toBeTruthy();
		const graph = screen.getByRole("img", { name: "科研概念 Wiki 关系网" });
		await waitFor(() => expect(graph.querySelectorAll("[data-node-id]")).toHaveLength(3));
		expect(within(graph).getByText("QC 口径")).toBeTruthy();
		expect(screen.getByRole("status").textContent).toBe("「Lab Vault」· 项目 liver-hcc · 3 篇笔记");
		expect(window.pi.knowledgeRead).toHaveBeenCalledWith({ query: "overview", cwd: "/work/liver-hcc" });
		expect(window.pi.knowledgeRead).toHaveBeenCalledWith({
			query: "graph",
			input: { revision: 7, limit: 160 },
			cwd: "/work/liver-hcc",
		});
	});

	it("lists recent notes and reads one through readNote with the bound revision", async () => {
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		expect(await screen.findByText("TOX 综述")).toBeTruthy();
		fireEvent.doubleClick(screen.getByRole("button", { name: "QC 口径" }));
		const reader = screen.getByTestId("kn-reader");
		expect(await within(reader).findByText("线粒体占比超过 15% 的样本剔除。")).toBeTruthy();
		expect(window.pi.knowledgeRead).toHaveBeenCalledWith({
			query: "readNote",
			input: { path: "Methods/QC.md", revision: 7 },
			cwd: "/work/liver-hcc",
		});
	});

	it("says so when no Vault is bound", async () => {
		VAULT.overview = () => ({
			state: "unconfigured",
			binding: null,
			project: null,
			index: null,
			recentNotes: [],
		});
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		await waitFor(() => expect(screen.getByRole("status").textContent).toContain("还没有绑定知识库 Vault"));
		expect(window.pi.knowledgeRead).toHaveBeenCalledTimes(1);
	});
});

describe("KnowledgeMemoryView memory layer (host memory API)", () => {
	it("the memory layer shows real entries for the current project and both layers", async () => {
		render(<KnowledgeMemoryView initialLayer="memory" />);
		expect(await screen.findByText("S07_Tumor 线粒体占比超阈值，已剔除")).toBeTruthy();
		expect(window.pi.memoryEntries).toHaveBeenCalledWith("/work/liver-hcc");
		expect(screen.getByText("本项目记忆 · liver-hcc · 2 条")).toBeTruthy();
		expect(screen.getByText("全局记忆 · 1 条")).toBeTruthy();
		expect(screen.getByText("待核对", { exact: false })).toBeTruthy();
		expect(tab(/^记忆/).textContent).toContain("3");
		fireEvent.change(screen.getByRole("searchbox"), { target: { value: "无衬线" } });
		expect(screen.getAllByTestId("v2-kn-memory-row")).toHaveLength(1);
	});

	it("edits, deletes with undo, and notes a new point through the host memory API", async () => {
		const pi = stubMemory();
		render(<KnowledgeMemoryView initialLayer="memory" />);
		const row = (await screen.findByText("图表一律用无衬线字体")).closest(
			"[data-testid=v2-kn-memory-row]",
		) as HTMLElement;
		fireEvent.click(within(row).getByRole("button", { name: "改" }));
		const dialog = screen.getByRole("dialog");
		fireEvent.change(within(dialog).getByPlaceholderText("一句话标题"), {
			target: { value: "图表用无衬线字体" },
		});
		fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
		await waitFor(() =>
			expect(pi.memoryEdit).toHaveBeenCalledWith(
				"/work/liver-hcc",
				GLOBAL.ref,
				expect.objectContaining({ title: "图表用无衬线字体", claim: "judgment" }),
			),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		fireEvent.click(screen.getByRole("button", { name: "撤销" }));
		await waitFor(() =>
			expect(pi.memoryUndo).toHaveBeenCalledWith("/work/liver-hcc", {
				kind: "file",
				layer: "global",
				revisionId: 42,
			}),
		);

		fireEvent.click(screen.getByRole("button", { name: "+ 记一条" }));
		const add = screen.getByRole("dialog");
		fireEvent.change(within(add).getByPlaceholderText("一句话标题"), {
			target: { value: "随访数据只用 2024 版" },
		});
		fireEvent.click(within(add).getByRole("button", { name: "保存" }));
		await waitFor(() =>
			expect(pi.memoryCreate).toHaveBeenCalledWith(
				"/work/liver-hcc",
				expect.objectContaining({
					layer: "project",
					kind: "file",
					claim: "fact",
					title: "随访数据只用 2024 版",
				}),
			),
		);
	});
});

const src = (ref: string) => ({ kind: "doi" as const, ref });
const SORTABLE = [
	entry({
		ref: { layer: "global", kind: "file", file: "a.md" },
		title: "旧反馈",
		type: "feedback",
		updatedAt: 10,
	}),
	entry({
		ref: { layer: "global", kind: "file", file: "b.md" },
		title: "新反馈",
		type: "feedback",
		updatedAt: 30,
	}),
	entry({
		ref: { layer: "global", kind: "file", file: "c.md" },
		title: "参考文献",
		type: "reference",
		updatedAt: 20,
		sources: [src("10.1/a"), src("10.1/b")],
	}),
	entry({
		ref: { layer: "global", kind: "file", file: "d.md" },
		title: "第三条反馈",
		type: "feedback",
		updatedAt: 5,
	}),
];

describe("KnowledgeMemoryView memory sorting (T805c)", () => {
	const rowTitles = () => screen.getAllByTestId("v2-kn-memory-row").map((row) => row.textContent);

	it("groups global memory by type (largest group first) and orders each group newest first", async () => {
		window.pi.memoryEntries = vi.fn(async () => ({ projectAvailable: false, project: [], global: SORTABLE }));
		render(<KnowledgeMemoryView initialLayer="memory" />);
		expect(await screen.findByText("全局记忆 · 4 条")).toBeTruthy();
		const heads = screen.getAllByTestId("v2-kn-memory-group-head").map((h) => h.textContent);
		expect(heads).toEqual(["反馈3 条", "参考1 条"]);
		const titles = rowTitles();
		expect(titles.findIndex((x) => x?.includes("新反馈"))).toBeLessThan(
			titles.findIndex((x) => x?.includes("旧反馈")),
		);
		expect(titles.findIndex((x) => x?.includes("旧反馈"))).toBeLessThan(
			titles.findIndex((x) => x?.includes("第三条反馈")),
		);
		expect(titles.findIndex((x) => x?.includes("第三条反馈"))).toBeLessThan(
			titles.findIndex((x) => x?.includes("参考文献")),
		);
	});

	it("switches to newest-first and by-source-count, remembering the choice", async () => {
		window.pi.memoryEntries = vi.fn(async () => ({ projectAvailable: false, project: [], global: SORTABLE }));
		render(<KnowledgeMemoryView initialLayer="memory" />);
		await screen.findByText("全局记忆 · 4 条");
		const sortSelect = within(screen.getByTestId("v2-kn-memory-sort")).getByRole("combobox");
		fireEvent.change(sortSelect, { target: { value: "recent" } });
		expect(screen.queryAllByTestId("v2-kn-memory-group-head")).toHaveLength(0);
		expect(rowTitles()[0]).toContain("新反馈");
		expect(rowTitles()[1]).toContain("参考文献");
		expect(localStorage.getItem(MEMORY_SORT_KEY)).toBe("recent");
		fireEvent.change(sortSelect, { target: { value: "sources" } });
		expect(rowTitles()[0]).toContain("参考文献");
		expect(rowTitles()[1]).toContain("新反馈");
	});
});

const SAMPLE_TIDY_DIFF =
	"--- a/Notes/p.md\n+++ b/Notes/p.md\n@@ -1,2 +1,4 @@\n+---\n+title: Protocol\n+---\n # p";

function stubPostBindPi() {
	const reads: Record<string, unknown> = {
		overview: {
			state: "bound",
			binding: { vaultId: "v1", revision: 9, label: "Lab Vault", vaultRoot: "/vault/lab" },
			project: "liver-hcc",
			index: { coverage: "ready", noteCount: 12 },
			recentNotes: [NOTE_A],
		},
		graph: { nodes: [], edges: [], totalNotes: 12 },
		recentByCategory: { groups: { method: [NOTE_A] } },
		reviews: { items: [{ id: "r1", path: "Wiki/A.md", title: "A" }] },
		tidyPlans: [],
		tidyFiles: {
			id: "plan-auto",
			total: 1,
			offset: 0,
			limit: 50,
			items: [{ path: "Notes/p.md", categories: ["frontmatter"], diff: SAMPLE_TIDY_DIFF }],
		},
	};
	const acts: Record<string, unknown> = {
		initSkeleton: { vaultRoot: "/vault/lab", dryRun: true, createdCount: 2, keptCount: 1, items: [] },
		healthCheck: { total: 4, counts: { frontmatter: 3, links: 1 } },
		createTidyPlan: { id: "plan-auto", files: 1, staged: true },
	};
	const pi = {
		...stubMemory(),
		getKnowledgeVaultConfig: vi.fn(async () => ({ vault: "/vault/lab", enabled: true })),
		saveKnowledgeVaultConfig: vi.fn(async (cfg: unknown) => cfg),
		formalKnowledgeVault: vi.fn(async () => null),
		pickDirectory: vi.fn(async () => "/vault/lab"),
		fileAction: vi.fn(async () => null),
		createSession: vi.fn(async (o: { cwd: string; initialBotId?: string }) => ({
			sessionId: "s-ant-1",
			cwd: o.cwd,
			botId: o.initialBotId,
		})),
		getExtensionCredentialStatus: vi.fn(async () => ({ keychain: true, zotero: false, webdavOrigins: [] })),
		knowledgeRead: vi.fn(async ({ query }: { query: string }) => reads[query] ?? {}),
		knowledgeAct: vi.fn(async ({ action }: { action: string }) => acts[action] ?? { ok: true }),
	};
	vi.stubGlobal("pi", pi);
	return pi;
}

describe("Knowledge Vault Post-Bind Wizard & Capabilities Strip (T831)", () => {
	it("opens VaultPostBindModal after bind and enters auto-scanned Diff tidy", async () => {
		const pi = stubPostBindPi();
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		await waitFor(() => expect(screen.getByTestId("v2-kn-capabilities-bar")).toBeTruthy());
		fireEvent.click(screen.getByTestId("v2-kn-head-bind-btn"));
		await waitFor(() => expect(screen.getByTestId("v2-kn-bind-submit")).toBeTruthy());
		fireEvent.click(screen.getByTestId("v2-kn-bind-submit"));
		await waitFor(() => expect(screen.getByTestId("v2-kn-post-bind-summary").textContent).toContain("12"));
		expect(screen.getByTestId("v2-kn-post-bind-summary").textContent).toContain("4");
		fireEvent.click(screen.getByTestId("v2-kn-post-bind-confirm"));
		await waitFor(() => expect(screen.getByTestId("v2-kn-diff-preview")).toBeTruthy());
		expect(pi.knowledgeAct).toHaveBeenCalledWith(expect.objectContaining({ action: "createTidyPlan" }));
		expect(screen.getByText("+title: Protocol")).toBeTruthy();
	});

	it("runs skeleton, Ant Bot, capabilities bar, and KnowledgeVaultPanel post-bind", async () => {
		const pi = stubPostBindPi();
		useUiStore.setState({ view: "memory", capabilityDrawer: null });
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		await waitFor(() => expect(screen.getByTestId("v2-kn-capabilities-bar")).toBeTruthy());
		fireEvent.click(screen.getByTestId("v2-kn-cap-open-dir"));
		await waitFor(() =>
			expect(pi.fileAction).toHaveBeenCalledWith("openDefault", "/vault/lab", "/vault/lab", null),
		);
		fireEvent.click(screen.getByTestId("v2-kn-cap-ant"));
		await waitFor(() =>
			expect(pi.createSession).toHaveBeenCalledWith(expect.objectContaining({ initialBotId: "knowledge" })),
		);
		fireEvent.click(screen.getByTestId("v2-kn-cap-sync"));
		expect(useUiStore.getState().view).toBe("skills");
		expect(useUiStore.getState().capabilityDrawer).toBe("knowledge");
		cleanup();
		render(<KnowledgeVaultPanel />);
		await waitFor(() => expect(screen.getByTestId("v2-kb-save-config")).toBeTruthy());
		fireEvent.click(screen.getByTestId("v2-kb-save-config"));
		await waitFor(() => expect(screen.getByTestId("v2-kn-post-bind-modal")).toBeTruthy());
		fireEvent.click(within(screen.getByTestId("v2-kn-post-bind-opt-skeleton")).getByRole("radio"));
		fireEvent.click(screen.getByTestId("v2-kn-post-bind-confirm"));
		await waitFor(() =>
			expect(pi.knowledgeAct).toHaveBeenCalledWith(
				expect.objectContaining({
					action: "initSkeleton",
					input: { vaultRoot: "/vault/lab", dryRun: false },
				}),
			),
		);
	});
});
