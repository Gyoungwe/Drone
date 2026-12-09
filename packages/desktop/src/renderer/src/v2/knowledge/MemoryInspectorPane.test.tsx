// @vitest-environment jsdom
import type { MemoryEntryView } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLanguage, useI18nStore } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSessionsStore } from "../../stores/sessions";
import { useToastsStore } from "../../stores/toasts";
import { useConfirmStore } from "../confirm-store";
import { KnowledgeMemoryView } from "./KnowledgeMemoryView";
import { useMemorySort } from "./memory-sort";

function makeEntry(over: Partial<MemoryEntryView> & Pick<MemoryEntryView, "ref" | "title">): MemoryEntryView {
	return {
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
	};
}

const ENTRY_A = makeEntry({
	ref: { layer: "project", kind: "file", file: "qc-threshold.md" },
	title: "单细胞线粒体阈值规范",
	body: "## 质控结论\n\n- 线粒体占比超过 **15%** 的样本一律剔除\n- 双细胞使用 `DoubletFinder` 复核",
	sources: [{ kind: "doi", ref: "10.1038/s41586-024-00001", label: "Nature 2024" }],
	authorKind: "bot",
	author: "bot:review",
	botId: "review",
});

const ENTRY_B = makeEntry({
	ref: { layer: "global", kind: "file", file: "figure-style.md" },
	title: "图表字体与配色偏好",
	body: "所有发表级图表使用 **Arial / Helvetica** 无衬线字体，色盲友好 Okabe-Ito 配色。",
	claim: "judgment",
});

function stubMemoryPi(entries: { project: MemoryEntryView[]; global: MemoryEntryView[] }) {
	const state = { project: [...entries.project], global: [...entries.global] };
	const memoryEdit = vi.fn(async (_cwd, ref, patch) => {
		const sameRef = (a: MemoryEntryView["ref"], b: MemoryEntryView["ref"]) =>
			a.layer === b.layer &&
			a.kind === b.kind &&
			(a.kind === "file" && b.kind === "file"
				? a.file === b.file
				: a.kind === "observation" && b.kind === "observation" && a.id === b.id);
		const updateList = (list: MemoryEntryView[]) =>
			list.map((item) => (sameRef(item.ref, ref) ? { ...item, ...patch, updatedAt: Date.now() } : item));
		state.project = updateList(state.project);
		state.global = updateList(state.global);
		return { revisionId: 91 };
	});
	const memoryDelete = vi.fn(async (_cwd, ref) => {
		state.project = state.project.filter(
			(e) => !(e.ref.kind === "file" && ref.kind === "file" && e.ref.file === ref.file),
		);
		state.global = state.global.filter(
			(e) => !(e.ref.kind === "file" && ref.kind === "file" && e.ref.file === ref.file),
		);
		return { removed: true, revisionId: 92 };
	});
	const pi = {
		memoryEntries: vi.fn(async () => ({
			projectAvailable: true,
			project: state.project,
			global: state.global,
		})),
		listBots: vi.fn(async () => [{ id: "review", name: "review", avatar: "mantis" }]),
		memoryCreate: vi.fn(async () => ({
			ref: { layer: "global", kind: "file", file: "new.md" },
			revisionId: 90,
		})),
		memoryEdit,
		memoryDelete,
		memoryUndo: vi.fn(async () => ({})),
		memoryClearProject: vi.fn(async () => ({ cleared: 0 })),
		memoryFindBySource: vi.fn(async () => [ENTRY_A]),
		listPendingMemoryProposals: vi.fn(async () => []),
		knowledgeRead: vi.fn(async () => ({ state: "unconfigured" })),
	};
	vi.stubGlobal("pi", pi);
	return { pi, memoryEdit, memoryDelete };
}

beforeEach(async () => {
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
	await loadLanguage("zh");
	useSessionsStore.setState({ cwd: "/work/liver-hcc" });
	useKnowledgeStore.setState({ targetCwd: "/work/liver-hcc", targetLayer: null });
	useI18nStore.setState({ language: "zh" });
	useToastsStore.setState({ toasts: [] });
	useMemorySort.setState({ mode: "groups" });
	vi.stubGlobal("requestAnimationFrame", () => 1);
	vi.stubGlobal("cancelAnimationFrame", () => undefined);
});

afterEach(() => {
	useConfirmStore.getState().settle(false);
	cleanup();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
	Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 });
});

async function testPreviewAndSwitch() {
	stubMemoryPi({ project: [ENTRY_A], global: [ENTRY_B] });
	render(<KnowledgeMemoryView initialLayer="memory" />);

	const aside = await screen.findByTestId("v2-shell-aside");
	expect(aside.textContent).not.toContain("[[]]");
	const rendered = await within(aside).findByTestId("v2-kn-mem-rendered");
	expect(rendered.textContent).toContain("质控结论");
	expect(rendered.textContent).toContain("DoubletFinder");
	expect(within(aside).getByTestId("v2-kn-mem-source-chip").textContent).toContain("Nature 2024");

	// Click second memory card and verify right pane updates
	const secondHit = screen.getByRole("button", { name: ENTRY_B.title });
	fireEvent.click(secondHit);
	await waitFor(() => {
		expect(within(aside).getByTestId("v2-kn-mem-rendered").textContent).toContain("Okabe-Ito");
	});
	expect(aside.textContent).toContain(ENTRY_B.title);
}

async function testInlineEditPreservesSources() {
	const { memoryEdit } = stubMemoryPi({ project: [ENTRY_A], global: [ENTRY_B] });
	render(<KnowledgeMemoryView initialLayer="memory" />);

	const aside = await screen.findByTestId("v2-shell-aside");
	await within(aside).findByTestId("v2-kn-mem-rendered");

	fireEvent.click(within(aside).getByTestId("v2-kn-mem-toggle-edit"));
	const titleInput = within(aside).getByTestId("v2-kn-mem-title-input");
	const bodyInput = within(aside).getByTestId("v2-kn-mem-body-input");
	fireEvent.change(titleInput, { target: { value: "单细胞线粒体阈值（修订）" } });
	fireEvent.change(bodyInput, { target: { value: "mt_pct <= 12% 更稳健。" } });
	fireEvent.click(within(aside).getByRole("button", { name: "判断" }));

	const saveBtn = within(aside).getByTestId("v2-kn-mem-save");
	expect(saveBtn.hasAttribute("disabled")).toBe(false);
	fireEvent.click(saveBtn);

	await waitFor(() => expect(memoryEdit).toHaveBeenCalledTimes(1));
	expect(memoryEdit).toHaveBeenCalledWith(
		"/work/liver-hcc",
		ENTRY_A.ref,
		expect.objectContaining({
			title: "单细胞线粒体阈值（修订）",
			body: "mt_pct <= 12% 更稳健。",
			claim: "judgment",
			sources: ENTRY_A.sources,
		}),
	);
	await within(aside).findByTestId("v2-kn-mem-rendered");
	expect(screen.getByRole("button", { name: /撤销/ })).toBeTruthy();
}

async function testDeleteFromInspector() {
	const { memoryDelete } = stubMemoryPi({ project: [ENTRY_A], global: [ENTRY_B] });
	render(<KnowledgeMemoryView initialLayer="memory" />);

	const aside = await screen.findByTestId("v2-shell-aside");
	await within(aside).findByTestId("v2-kn-mem-rendered");

	const delBtn = within(aside).getByRole("button", { name: /删/ });
	fireEvent.click(delBtn);
	await waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
	useConfirmStore.getState().settle(true);

	await waitFor(() => expect(memoryDelete).toHaveBeenCalledWith("/work/liver-hcc", ENTRY_A.ref));
}

async function testEmptyMemoryState() {
	stubMemoryPi({ project: [], global: [] });
	render(<KnowledgeMemoryView initialLayer="memory" />);

	const aside = await screen.findByTestId("v2-shell-aside");
	const empty = await within(aside).findByTestId("v2-kn-mem-empty");
	expect(empty.textContent).toContain("点击左侧任一记忆卡片");
	expect(aside.textContent).not.toContain("[[]]");
}

const OBSERVATION_ENTRY = makeEntry({
	ref: { layer: "project", kind: "observation", id: 7 },
	kind: "observation",
	title: "自动记录：Seurat 版本兼容性",
	body: "Seurat v5 默认使用 Assay5 层，需先 `JoinLayers()`。",
	claim: "fact",
});

async function testObservationEditAndSearchFilterSync() {
	const { memoryEdit } = stubMemoryPi({ project: [ENTRY_A, OBSERVATION_ENTRY], global: [ENTRY_B] });
	render(<KnowledgeMemoryView initialLayer="memory" />);

	const aside = await screen.findByTestId("v2-shell-aside");
	await within(aside).findByTestId("v2-kn-mem-rendered");

	// Select observation memory and verify sources editor is hidden and sources are not sent
	fireEvent.click(screen.getByRole("button", { name: OBSERVATION_ENTRY.title }));
	fireEvent.click(within(aside).getByTestId("v2-kn-mem-toggle-edit"));
	expect(within(aside).queryByTestId("v2-kn-editor-sources")).toBeNull();
	fireEvent.change(within(aside).getByTestId("v2-kn-mem-body-input"), {
		target: { value: "Seurat v5 需先 JoinLayers() 再导矩阵。" },
	});
	fireEvent.click(within(aside).getByTestId("v2-kn-mem-save"));
	await waitFor(() => expect(memoryEdit).toHaveBeenCalledTimes(1));
	const lastPatch = memoryEdit.mock.calls[0]?.[2] as Record<string, unknown>;
	expect(lastPatch).not.toHaveProperty("sources");
	expect(lastPatch.body).toBe("Seurat v5 需先 JoinLayers() 再导矩阵。");

	// Search query filtering out selected entry updates inspector to matching entry, and empty on no match
	const searchInput = screen.getByPlaceholderText(/搜索/);
	fireEvent.change(searchInput, { target: { value: "Okabe-Ito" } });
	await waitFor(() => {
		expect(within(aside).getByTestId("v2-kn-mem-rendered").textContent).toContain("Okabe-Ito");
	});
	fireEvent.change(searchInput, { target: { value: "no-such-memory-token" } });
	expect(await within(aside).findByTestId("v2-kn-mem-empty")).toBeTruthy();
	expect(aside.textContent).not.toContain("[[]]");
}

describe("MemoryInspectorPane right-pane preview and inline editing", () => {
	it("renders full markdown and sources on memory layer and switches on card click", testPreviewAndSwitch);
	it(
		"edits title, claim, and body inline while preserving sources and showing undo notice",
		testInlineEditPreservesSources,
	);
	it("deletes memory entry from right pane after confirmation", testDeleteFromInspector);
	it(
		"shows clear empty guidance without empty wikilink brackets when no memories exist",
		testEmptyMemoryState,
	);
	it(
		"omits sources for observation edits and syncs inspector when search filters out selection",
		testObservationEditAndSearchFilterSync,
	);
});
