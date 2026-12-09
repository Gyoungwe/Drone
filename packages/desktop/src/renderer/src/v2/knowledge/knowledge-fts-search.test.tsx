// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSessionsStore } from "../../stores/sessions";
import { KnowledgeMemoryView } from "./KnowledgeMemoryView";

const RECENT_NOTE = { path: "Methods/QC.md", title: "QC 口径", kind: "method", updatedAt: 2 };
const OLD_HIT = {
	path: "Wiki/MitoQC-Adaptive-MAD.md",
	title: "线粒体自适应 MAD 质控",
	kind: "wiki",
	hash: "h1",
	text: "采用 scMitoMAD-2026 算法与 theta=2.4 阈值自动过滤低质量细胞。",
	startLine: 12,
	endLine: 15,
};

function setupPiMock(
	searchHandler: (input: { query?: string; revision?: number; limit?: number }) => Promise<unknown>,
) {
	const knowledgeRead = vi.fn(
		async ({ query, input }: { query: string; input?: Record<string, unknown> }) => {
			if (query === "overview") {
				return {
					state: "bound",
					binding: { vaultId: "v", revision: 9, label: "Lab Vault" },
					project: "mito-qc",
					index: { coverage: "ready", noteCount: 50 },
					recentNotes: [RECENT_NOTE],
				};
			}
			if (query === "graph") {
				return {
					nodes: [
						{ path: RECENT_NOTE.path, title: RECENT_NOTE.title, kind: "method", degree: 1 },
						{ path: OLD_HIT.path, title: OLD_HIT.title, kind: "wiki", degree: 2 },
					],
					edges: [],
					totalNotes: 50,
				};
			}
			if (query === "recentByCategory") return { groups: { method: [RECENT_NOTE] } };
			if (query === "search")
				return searchHandler((input ?? {}) as { query?: string; revision?: number; limit?: number });
			if (query === "readNote")
				return {
					path: input?.path,
					missing: false,
					title: OLD_HIT.title,
					kind: "wiki",
					text: "# 旧笔记\n\nscMitoMAD 全文正文。",
					startLine: 1,
					endLine: 3,
					totalLines: 3,
					truncated: false,
				};
			if (query === "reviews") return { items: [] };
			if (query === "tidyPlans") return [];
			return null;
		},
	);

	(window as unknown as { pi: Record<string, unknown> }).pi = {
		knowledgeRead,
		memoryEntries: vi.fn(async () => ({ projectAvailable: false, project: null, global: [] })),
		listBots: vi.fn(async () => []),
	};
	return { knowledgeRead };
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: "/lab/project" });
	useKnowledgeStore.setState({ targetCwd: "/lab/project", targetLayer: null });
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("KnowledgeMemoryView FTS search", () => {
	it("fetches backend FTS hits for body entity not in recent 40 and renders excerpt, then restores on clear", async () => {
		const { knowledgeRead } = setupPiMock(async (input) => ({
			query: input.query ?? "",
			revision: 9,
			bindingRevision: 9,
			coverage: "ready",
			complete: true,
			hits: input.query === "scMitoMAD-2026" ? [OLD_HIT] : [],
		}));

		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		await waitFor(() => expect(screen.getByText("QC 口径")).toBeTruthy());

		const input = screen.getByRole("searchbox");
		fireEvent.change(input, { target: { value: "scMitoMAD-2026" } });

		await waitFor(() => {
			expect(screen.getByText("线粒体自适应 MAD 质控")).toBeTruthy();
			expect(screen.getByText(/scMitoMAD-2026 算法与 theta=2.4/)).toBeTruthy();
		});
		expect(knowledgeRead).toHaveBeenCalledWith({
			query: "search",
			input: { query: "scMitoMAD-2026", revision: 9, limit: 40 },
			cwd: "/lab/project",
		});

		fireEvent.change(input, { target: { value: "" } });
		await waitFor(() => {
			expect(screen.getByText("QC 口径")).toBeTruthy();
			expect(screen.queryByText("线粒体自适应 MAD 质控")).toBeNull();
		});
	});
});

describe("KnowledgeMemoryView FTS search race and fallback", () => {
	it("discards stale FTS responses when a newer query resolves first", async () => {
		let resolveFirst!: (val: unknown) => void;
		let resolveSecond!: (val: unknown) => void;

		setupPiMock(
			(input) =>
				new Promise((resolve) => {
					if (input.query === "first-term") resolveFirst = resolve;
					else resolveSecond = resolve;
				}),
		);

		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		await waitFor(() => expect(screen.getByText("QC 口径")).toBeTruthy());

		const input = screen.getByRole("searchbox");
		fireEvent.change(input, { target: { value: "first-term" } });
		await new Promise((r) => setTimeout(r, 240));
		fireEvent.change(input, { target: { value: "second-term" } });
		await new Promise((r) => setTimeout(r, 240));

		resolveSecond({
			query: "second-term",
			revision: 9,
			bindingRevision: 9,
			coverage: "ready",
			complete: true,
			hits: [{ ...OLD_HIT, path: "Wiki/New.md", title: "最新命中", text: "最新正文片段" }],
		});
		await waitFor(() => expect(screen.getByText("最新命中")).toBeTruthy());

		resolveFirst({
			query: "first-term",
			revision: 9,
			bindingRevision: 9,
			coverage: "ready",
			complete: true,
			hits: [{ ...OLD_HIT, path: "Wiki/Stale.md", title: "过期命中", text: "过期片段" }],
		});
		await new Promise((r) => setTimeout(r, 30));
		expect(screen.getByText("最新命中")).toBeTruthy();
		expect(screen.queryByText("过期命中")).toBeNull();
	});

	it("falls back to local title filter gracefully when backend FTS search rejects", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		setupPiMock(async () => {
			throw new Error("fts unavailable");
		});

		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		await waitFor(() => expect(screen.getByText("QC 口径")).toBeTruthy());

		const input = screen.getByRole("searchbox");
		fireEvent.change(input, { target: { value: "QC" } });
		await new Promise((r) => setTimeout(r, 250));

		expect(screen.getByText("QC 口径")).toBeTruthy();
		expect(warnSpy).toHaveBeenCalled();
	});
});

describe("KnowledgeMemoryView FTS adversarial boundaries", () => {
	const hitResult = (hits: unknown[]) => ({
		query: "q",
		revision: 9,
		bindingRevision: 9,
		coverage: "ready",
		complete: true,
		hits,
	});

	it("never renders an in-flight hit from the previous project after cwd switches", async () => {
		let resolveOld!: (val: unknown) => void;
		const { knowledgeRead } = setupPiMock(
			() =>
				new Promise((resolve) => {
					resolveOld ??= resolve;
				}),
		);
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		await waitFor(() => expect(screen.getByText("QC 口径")).toBeTruthy());
		fireEvent.change(screen.getByRole("searchbox"), { target: { value: "scMitoMAD" } });
		await waitFor(() =>
			expect(knowledgeRead).toHaveBeenCalledWith(
				expect.objectContaining({ query: "search", cwd: "/lab/project" }),
			),
		);
		act(() => {
			useSessionsStore.setState({ cwd: "/lab/other" });
			useKnowledgeStore.setState({ targetCwd: "/lab/other" });
		});
		resolveOld(hitResult([{ ...OLD_HIT, path: "Wiki/OldProject.md", title: "旧项目命中" }]));
		await new Promise((r) => setTimeout(r, 30));
		expect(screen.queryByText("旧项目命中")).toBeNull();
	});

	it("opens a hit outside the recent 40 in the inspector and reader without undefined", async () => {
		const { knowledgeRead } = setupPiMock(async () => hitResult([OLD_HIT]));
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		await waitFor(() => expect(screen.getByText("QC 口径")).toBeTruthy());
		fireEvent.change(screen.getByRole("searchbox"), { target: { value: "scMitoMAD-2026" } });
		const row = await screen.findByRole("button", { name: OLD_HIT.title });
		fireEvent.doubleClick(row);
		const reader = screen.getByTestId("kn-reader");
		expect(await within(reader).findByText("scMitoMAD 全文正文。")).toBeTruthy();
		expect(reader.textContent).not.toContain("undefined");
		expect(knowledgeRead).toHaveBeenCalledWith({
			query: "readNote",
			input: { path: OLD_HIT.path, revision: 9 },
			cwd: "/lab/project",
		});
	});
});
