// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { stripYamlFrontmatter } from "../../lib/format";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSessionsStore } from "../../stores/sessions";
import { useToastsStore } from "../../stores/toasts";
import { useConfirmStore } from "../confirm-store";
import { KnowledgeMemoryView } from "./KnowledgeMemoryView";
import { filterNodes, focusGraphNodes, withoutPath } from "./kn-mutations";
import { preprocessWikiLinks } from "./ReaderSections";
import type { WikiEdge, WikiNode } from "./types";
import { classifyWikiNode, detectFileExt, extractLinkedPdf } from "./vault-data";

function makeNode(id: string, slug: string, kind: string, tier: WikiNode["tier"] = "satellite"): WikiNode {
	return {
		id,
		slug,
		kind,
		category: classifyWikiNode({ kind, path: id }),
		tier,
		tone: "ok",
		x: 0,
		y: 0,
		summary: slug,
		relatedIds: [],
		docIds: [],
		memoryIds: [],
		solidified: true,
	};
}

function createVaultPi(root: string | null = "/vault") {
	return {
		memoryEntries: vi.fn(async () => ({ projectAvailable: true, project: [], global: [] })),
		listBots: vi.fn(async () => []),
		memoryCreate: vi.fn(async () => ({
			ref: { layer: "project", kind: "file", file: "cited.md" },
			revisionId: 10,
		})),
		memoryEdit: vi.fn(async () => ({})),
		memoryDelete: vi.fn(async () => ({ removed: true })),
		memoryUndo: vi.fn(async () => ({})),
		memoryClearProject: vi.fn(async () => ({ cleared: 0 })),
		fileAction: vi.fn(async () => null),
		knowledgeRead: vi.fn(async ({ query }: { query: string }) => {
			if (query === "overview") {
				return {
					state: "bound",
					binding: { vaultId: "v", revision: 3, label: "Lab", ...(root ? { root } : {}) },
					project: "liver-hcc",
					index: { coverage: "ready", noteCount: 1 },
					recentNotes: [{ path: "Wiki/TOX.md", title: "TOX 机制", kind: "wiki", updatedAt: 5 }],
				};
			}
			if (query === "graph") {
				return {
					nodes: [{ path: "Wiki/TOX.md", title: "TOX 机制", kind: "wiki", degree: 1 }],
					edges: [],
					totalNotes: 1,
				};
			}
			if (query === "recentByCategory") return { groups: {} };
			if (query === "readNote") {
				return {
					path: "Wiki/TOX.md",
					missing: false,
					title: "TOX 机制",
					kind: "wiki",
					text: "## 核心结论\n\nTOX 驱动终末耗竭。",
					startLine: 1,
					endLine: 3,
					totalLines: 3,
					truncated: false,
				};
			}
			return null;
		}),
	};
}

describe("vault-data PDF & Wiki classification", () => {
	it("detects PDF, CSV, H5AD and MD extensions from path", () => {
		expect(detectFileExt("Papers/nature2024.PDF")).toBe("PDF");
		expect(detectFileExt("Data/meta.csv")).toBe("CSV");
		expect(detectFileExt("Data/matrix.h5ad")).toBe("H5AD");
		expect(detectFileExt("Wiki/TOX.md")).toBe("MD");
	});

	it("extracts linked PDF from frontmatter, wikilinks and markdown links", () => {
		expect(extractLinkedPdf("---\npdf: tox.pdf\n---\nBody", "Papers/TOX.md")).toBe("Papers/tox.pdf");
		expect(extractLinkedPdf("See [[attachments/study.pdf|Paper]]", "Notes/a.md")).toBe(
			"attachments/study.pdf",
		);
		expect(extractLinkedPdf("Read [full text](local.pdf#page=2)", "Library/Papers/p1.md")).toBe(
			"Library/Papers/local.pdf",
		);
		expect(extractLinkedPdf("Web [pdf](https://example.com/a.pdf)", "Notes/a.md")).toBeUndefined();
	});

	it("preprocesses [[Wiki]] links while preserving inline and fenced code", () => {
		const src = "See [[TOX]] and [[CD8|T细胞]], keep `[[code]]` and:\n```\n[[fenced]]\n```";
		const out = preprocessWikiLinks(src, true);
		expect(out).toContain("[TOX](drone-wiki://TOX)");
		expect(out).toContain("[T细胞](drone-wiki://CD8)");
		expect(out).toContain("`[[code]]`");
		expect(out).toContain("```\n[[fenced]]\n```");
	});

	it("neutralizes dangerous URI schemes and encodes parentheses in [[Wiki]] targets", () => {
		expect(preprocessWikiLinks("[[javascript:alert(1)|click]]", true)).toBe("click");
		expect(preprocessWikiLinks("[[data:text/html,<script>|bad]]", true)).toBe("bad");
		const paren = preprocessWikiLinks("[[CD8(exhausted)|T[cell]]]", true);
		expect(paren).toContain("drone-wiki://CD8%28exhausted%29");
		expect(paren).not.toContain("javascript:");
	});

	it("strips leading YAML frontmatter without touching body horizontal rules", () => {
		const raw = "---\ntitle: Note\ntags: [a, b]\n---\n\n# Heading\n\nBody\n\n---\n\nFooter";
		expect(stripYamlFrontmatter(raw)).toBe("# Heading\n\nBody\n\n---\n\nFooter");
		expect(stripYamlFrontmatter("# Plain Heading\n\nText")).toBe("# Plain Heading\n\nText");
	});

	it("classifies Wiki nodes and filters concepts by default when Wiki/ concepts exist", () => {
		const nodes = [
			makeNode("Wiki/TOX.md", "TOX", "wiki", "hub"),
			makeNode("Library/Papers/P1.md", "Paper 1", "paper"),
			makeNode("Library/Software/Seurat.md", "Seurat", "software"),
		];
		expect(filterNodes(nodes, "", "wiki").map((n) => n.id)).toEqual(["Wiki/TOX.md"]);
		expect(filterNodes(nodes, "", "paper").map((n) => n.id)).toEqual(["Library/Papers/P1.md"]);
		expect(filterNodes(nodes, "", "software").map((n) => n.id)).toEqual(["Library/Software/Seurat.md"]);
		expect(filterNodes(nodes, "", "all")).toHaveLength(3);

		const edges: WikiEdge[] = [
			{ id: "e1", from: "Wiki/TOX.md", to: "Library/Papers/P1.md", rel: "", kind: "evidence" },
		];
		expect(focusGraphNodes(nodes, edges, "Wiki/TOX.md", false, 1).map((n) => n.id)).toEqual([
			"Wiki/TOX.md",
			"Library/Papers/P1.md",
		]);
		expect(focusGraphNodes(nodes, edges, "Wiki/TOX.md", true, 1)).toHaveLength(3);
		const pruned = withoutPath({ docs: [], nodes, edges, memories: [] }, "Wiki/TOX.md");
		expect(pruned.nodes).toHaveLength(2);
		expect(pruned.edges).toHaveLength(0);
	});
});

describe("KnowledgeMemoryView T794c real memory save & trash delete", () => {
	beforeEach(() => {
		Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
		useSessionsStore.setState({ cwd: "/work/liver-hcc" });
		useKnowledgeStore.setState({ targetCwd: "/work/liver-hcc", targetLayer: null });
		useI18nStore.setState({ language: "zh" });
		useToastsStore.setState({ toasts: [] });
		useConfirmStore.setState({ pending: null });
		vi.stubGlobal("requestAnimationFrame", () => 1);
		vi.stubGlobal("cancelAnimationFrame", () => undefined);
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 });
	});

	it("saves real memory with provenance and trashes vault doc on confirm", async () => {
		const pi = createVaultPi();
		vi.stubGlobal("pi", pi);
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		expect((await screen.findAllByText("TOX 机制")).length).toBeGreaterThan(0);
		fireEvent.click(screen.getByRole("button", { name: "阅读原文" }));
		expect(await screen.findByText("TOX 驱动终末耗竭。")).toBeTruthy();

		fireEvent.click(screen.getByRole("button", { name: "+ 摘录为记忆" }));
		await waitFor(() =>
			expect(pi.memoryCreate).toHaveBeenCalledWith(
				"/work/liver-hcc",
				expect.objectContaining({
					layer: "project",
					kind: "file",
					body: expect.stringContaining("来源：Wiki/TOX.md (L1–3 / 3)"),
				}),
			),
		);

		const askSpy = vi.spyOn(useConfirmStore.getState(), "ask").mockResolvedValueOnce(true);
		const firstDel = screen.getAllByRole("button", { name: "删除" })[0];
		if (firstDel) fireEvent.click(firstDel);
		await waitFor(() => expect(pi.fileAction).toHaveBeenCalledWith("trash", "Wiki/TOX.md", "/vault", null));
		expect(askSpy).toHaveBeenCalled();
	});

	it("opens markdown notes in external editor from both reader topbar and inspector", async () => {
		const pi = createVaultPi();
		vi.stubGlobal("pi", pi);
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		expect((await screen.findAllByText("TOX 机制")).length).toBeGreaterThan(0);
		fireEvent.click(screen.getByRole("button", { name: "阅读原文" }));
		expect(await screen.findByText("TOX 驱动终末耗竭。")).toBeTruthy();

		fireEvent.click(screen.getByTestId("kn-open-external"));
		await waitFor(() =>
			expect(pi.fileAction).toHaveBeenCalledWith("openInEditor", "Wiki/TOX.md", "/vault", null),
		);
		fireEvent.click(screen.getByTestId("kn-inspector-open-external"));
		await waitFor(() => expect(pi.fileAction).toHaveBeenCalledTimes(2));
	});
});

describe("KnowledgeMemoryView vault root resolution guards", () => {
	beforeEach(() => {
		Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
		useSessionsStore.setState({ cwd: "/work/liver-hcc" });
		useKnowledgeStore.setState({ targetCwd: "/work/liver-hcc", targetLayer: null });
		useI18nStore.setState({ language: "zh" });
		useToastsStore.setState({ toasts: [] });
		useConfirmStore.setState({ pending: null });
		vi.stubGlobal("requestAnimationFrame", () => 1);
		vi.stubGlobal("cancelAnimationFrame", () => undefined);
	});

	afterEach(() => {
		cleanup();
		vi.unstubAllGlobals();
		Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1024 });
	});

	it("resolves vaultRoot from getKnowledgeVaultConfig when overview.binding omits root", async () => {
		const pi = {
			...createVaultPi(null),
			getKnowledgeVaultConfig: vi.fn(async () => ({ vault: "/vault-from-settings", enabled: true })),
		};
		vi.stubGlobal("pi", pi);
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		expect((await screen.findAllByText("TOX 机制")).length).toBeGreaterThan(0);
		vi.spyOn(useConfirmStore.getState(), "ask").mockResolvedValueOnce(true);
		const firstDel = screen.getAllByRole("button", { name: "删除" })[0];
		if (firstDel) fireEvent.click(firstDel);
		await waitFor(() =>
			expect(pi.fileAction).toHaveBeenCalledWith("trash", "Wiki/TOX.md", "/vault-from-settings", null),
		);
	});

	it("refuses to call fileAction('trash') when vaultRoot cannot be resolved", async () => {
		const pi = createVaultPi(null);
		vi.stubGlobal("pi", pi);
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		expect((await screen.findAllByText("TOX 机制")).length).toBeGreaterThan(0);
		vi.spyOn(useConfirmStore.getState(), "ask").mockResolvedValueOnce(true);
		const firstDel = screen.getAllByRole("button", { name: "删除" })[0];
		if (firstDel) fireEvent.click(firstDel);
		await waitFor(() =>
			expect(
				useToastsStore.getState().toasts.some((t) => t.titleKey === "memoryPage.v2.toast.trashFailed"),
			).toBe(true),
		);
		expect(pi.fileAction).not.toHaveBeenCalled();
	});
});
