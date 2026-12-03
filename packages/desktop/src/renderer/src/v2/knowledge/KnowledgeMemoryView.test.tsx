// @vitest-environment jsdom
import type { MemoryEntryView } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useToastsStore } from "../../stores/toasts";
import { KnowledgeMemoryView } from "./KnowledgeMemoryView";

vi.stubGlobal("React", React);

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
	useI18nStore.setState({ language: "zh" });
	useToastsStore.setState({ toasts: [] });
	vi.stubGlobal("requestAnimationFrame", () => 1);
	vi.stubGlobal("cancelAnimationFrame", () => undefined);
	stubMemory();
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

const tab = (name: RegExp) => screen.getByRole("tab", { name });

describe("KnowledgeMemoryView (pi-knowledge read topic)", () => {
	it("draws the Wiki graph from the bound Vault, scoped to the current project", async () => {
		render(<KnowledgeMemoryView />);
		expect(screen.getByRole("heading", { name: "知识与记忆" })).toBeTruthy();
		const graph = screen.getByRole("img", { name: "科研概念 Wiki 关系网" });
		await waitFor(() => expect(graph.querySelectorAll("[data-node-id]")).toHaveLength(3));
		expect(within(graph).getByText("[[QC 口径]]")).toBeTruthy();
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
		expect(screen.getByText("项目记忆 · liver-hcc")).toBeTruthy();
		expect(screen.getByText("全局记忆 · 所有项目通用")).toBeTruthy();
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
