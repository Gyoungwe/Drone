// @vitest-environment jsdom
import type { PendingMemoryProposal } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { enKnowledgeV2 } from "../../i18n/sections/knowledge-v2.en";
import { zhKnowledgeV2 } from "../../i18n/sections/knowledge-v2.zh";
import { useSessionsStore } from "../../stores/sessions";
import { DiffPreviewPane } from "./DiffPreviewPane";
import { KnowledgeMemoryView } from "./KnowledgeMemoryView";
import { MemoryProposalBanner } from "./MemoryProposalBanner";

function installBoundVaultPi(overrides: Record<string, unknown> = {}) {
	const pi = {
		knowledgeRead: vi.fn(async ({ query }: { query: string }) => {
			if (query === "overview") {
				return {
					state: "ready",
					binding: { vaultId: "v1", revision: 3, label: "LabVault" },
					project: null,
					index: { coverage: "ready", noteCount: 2 },
					recentNotes: [
						{
							path: "Notes/batch-qc.md",
							title: "Batch QC Notes",
							kind: "concept",
							updatedAt: 1_700_000_000_000,
						},
					],
				};
			}
			if (query === "graph") {
				return {
					nodes: [{ path: "Notes/batch-qc.md", title: "Batch-QC", kind: "concept", degree: 1 }],
					edges: [],
					totalNotes: 1,
				};
			}
			if (query === "reviews") return { items: [] };
			if (query === "tidyPlans") return [];
			return {};
		}),
		knowledgeAct: vi.fn(async () => ({ ok: true })),
		memoryEntries: vi.fn(async () => ({ items: [] })),
		listBots: vi.fn(async () => []),
		listPendingMemoryProposals: vi.fn(async () => []),
		resolveDecisionOutcome: vi.fn(async () => ({ recorded: true })),
		...overrides,
	};
	Object.defineProperty(window, "pi", { value: pi, configurable: true, writable: true });
	return pi;
}

describe("T883-b Knowledge & Memory IA Slimming", () => {
	beforeEach(() => {
		useI18nStore.setState({ language: "zh" });
		useSessionsStore.setState({
			cwd: "/work/rna-seq",
			sessions: [
				{
					sessionId: "sess-alpha",
					name: "单细胞质控复盘",
					cwd: "/work/rna-seq",
					createdAt: 1_700_000_000_000,
					updatedAt: 1_700_000_000_000,
				},
			],
		} as never);
	});

	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("UX-009/UX-022: slims PageHead to settings + primary tidy and removes duplicate tidy in capabilities bar", async () => {
		installBoundVaultPi();
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		await waitFor(() => expect(screen.getByTestId("v2-kn-capabilities-bar")).toBeTruthy());

		expect(screen.getByTestId("v2-kn-head-bind-btn")).toBeTruthy();
		expect(screen.getByTestId("v2-kn-head-tidy-btn").className).toContain("v2-btn--primary");
		expect(screen.queryByRole("button", { name: "蚂蚁联动抽取" })).toBeNull();
		expect(screen.queryByTestId("v2-kn-cap-tidy")).toBeNull();
		const menu = screen.getByTestId("v2-kn-cap-more-menu");
		expect(menu.getAttribute("popover")).toBe("auto");
		expect(screen.getByTestId("v2-kn-cap-more").getAttribute("popovertarget")).toBe(menu.id);
		expect(screen.getByTestId("v2-kn-cap-open-dir")).toBeTruthy();
	});

	it("UX-010/UX-040: uses Switch for physics, corner view switch, and shows clearable empty state on unmatched query", async () => {
		installBoundVaultPi();
		render(<KnowledgeMemoryView initialLayer="wiki" />);
		await waitFor(() => expect(screen.getByTestId("wiki-view-switch")).toBeTruthy());

		expect(screen.getByRole("switch")).toBeTruthy();
		const search = screen.getByRole("searchbox");
		fireEvent.change(search, { target: { value: "no-such-wiki-entry-xyz" } });
		const empty = await screen.findByTestId("wiki-graph-empty");
		expect(empty.textContent).toContain("暂无词条");

		fireEvent.click(screen.getByTestId("wiki-clear-filters-btn"));
		await waitFor(() => expect(screen.queryByTestId("wiki-graph-empty")).toBeNull());
	});
});

describe("T883-b Copy, Localization, Diff & Proposals", () => {
	beforeEach(() => {
		useI18nStore.setState({ language: "zh" });
		useSessionsStore.setState({
			cwd: "/work/rna-seq",
			sessions: [
				{
					sessionId: "sess-alpha",
					name: "单细胞质控复盘",
					cwd: "/work/rna-seq",
					createdAt: 1_700_000_000_000,
					updatedAt: 1_700_000_000_000,
				},
			],
		} as never);
	});

	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("UX-023: empty knowledge copy no longer references non-existent + Import material button", () => {
		expect(zhKnowledgeV2.kb.empty).not.toContain("+ 导入资料");
		expect(enKnowledgeV2.kb.empty).not.toContain("+ Import material");
	});

	it("UX-024: localizes raw English runtime errors in vault status pill", async () => {
		installBoundVaultPi({
			knowledgeRead: vi.fn(async () => {
				throw new Error("429 Too Many Requests");
			}),
		});
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		await waitFor(() => expect(screen.getByRole("status").textContent).not.toContain("Too Many Requests"));
	});

	it("UX-025: DiffPreviewPane uses restrained secondary/ghost buttons instead of black Segmented", () => {
		render(<DiffPreviewPane path="Notes/a.md" diff="+hello\n-world" summary="summary" />);
		const diffBtn = screen.getByRole("button", { name: "Unified Diff" });
		const detailBtn = screen.getByRole("button", { name: "变更说明" });
		expect(diffBtn.getAttribute("aria-pressed")).toBe("true");
		expect(detailBtn.getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(detailBtn);
		expect(detailBtn.getAttribute("aria-pressed")).toBe("true");
	});

	it("UX-026: MemoryProposalBanner leads with human-readable target and session name instead of raw hash", async () => {
		const proposals: PendingMemoryProposal[] = [
			{
				sessionId: "sess-alpha",
				cwd: "/work/rna-seq",
				traceId: "abcd1234-full-trace",
				worthMemory: true,
				worthVault: false,
				createdAt: 1_700_000_000_000,
			},
		];
		installBoundVaultPi({
			listPendingMemoryProposals: vi.fn(async () => proposals),
		});
		render(<MemoryProposalBanner cwd="/work/rna-seq" />);
		const card = await screen.findByTestId("memory-proposal-card-abcd1234");
		expect(card.textContent).toContain("沉淀提案 ·");
		expect(card.textContent).toContain("来自会话「单细胞质控复盘」");
		expect(card.textContent).toContain("追踪 abcd1234");
	});
});
