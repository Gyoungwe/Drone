// @vitest-environment jsdom
import type { MemoryEntryView } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useBriefStore } from "../skills/brief-store";
import { KnowledgeMemoryView } from "./KnowledgeMemoryView";
import { MemoryConsolidateModal } from "./MemoryConsolidateModal";
import {
	buildConsolidationPlan,
	groupMemoriesByTheme,
	loadConsolidationSnapshot,
} from "./memory-consolidate";
import { VaultDeepContentTidyModal } from "./VaultDeepContentTidyModal";
import { formatConciseZhName, resolveKnownDomainZhName, sanitizeWikiNodeTitle } from "./wiki-node-names";

vi.stubGlobal("React", React);

const sampleMemories: MemoryEntryView[] = [
	{
		ref: { layer: "project", kind: "file", file: "a.md" },
		layer: "project",
		kind: "file",
		type: "project",
		claim: "fact",
		author: null,
		authorKind: "user",
		legacy: false,
		reviewAs: "fact",
		externallyModified: false,
		userEdited: false,
		title: "RNA-seq QC 阈值",
		description: "过滤线粒体比例",
		body: "单细胞与 RNA-seq 质控保留 MT < 15%。",
		updatedAt: 1000,
	},
	{
		ref: { layer: "project", kind: "file", file: "b.md" },
		layer: "project",
		kind: "file",
		type: "project",
		claim: "fact",
		author: null,
		authorKind: "user",
		legacy: false,
		reviewAs: "fact",
		externallyModified: false,
		userEdited: false,
		title: "RNA-seq 质控参数",
		description: "DESeq2 低表达过滤",
		body: "RNA-seq 质控要求基线 counts >= 10，再跑 DESeq2。",
		updatedAt: 2000,
	},
	{
		ref: { layer: "global", kind: "file", file: "c.md" },
		layer: "global",
		kind: "file",
		type: "user",
		claim: "judgment",
		author: null,
		authorKind: "user",
		legacy: false,
		reviewAs: "judgment",
		externallyModified: false,
		userEdited: false,
		title: "回复语言偏好",
		description: "中文沟通",
		body: "默认使用简体中文沟通。",
		updatedAt: 3000,
	},
];

beforeEach(() => {
	localStorage.clear();
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: "/lab/project", sessions: [], activeSessionId: null });
	useBriefStore.setState({ briefs: {}, progress: null });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("Mark #14 — Wiki node naming & sanitization", () => {
	it("sanitizes raw [[xxx.html]] slugs into clean human-readable fallback titles", () => {
		expect(sanitizeWikiNodeTitle("[[tximport-release-vignette.html]]", 32)).toBe("tximport release vignette");
		expect(sanitizeWikiNodeTitle("notes/rna_seq-qc.md", 32)).toBe("rna seq qc");
		expect(formatConciseZhName("tximport 转录本定量指南。用于生信分析", 12)).toBe("tximport 转录…");
		expect(formatConciseZhName("转录本定量指南。", 12)).toBe("转录本定量指南");
		expect(formatConciseZhName("为知识图谱节点提供十二字短名")).toBe("");
		expect(formatConciseZhName("一个供助手调用的方法，用于读取数据")).toBe("");
		expect(resolveKnownDomainZhName("tximport release vignette")).toBe("tximport 转录本定量");
		expect(resolveKnownDomainZhName("STAR manual")).toBe("STAR 序列比对");
		expect(resolveKnownDomainZhName("DESeq2 release vignette")).toBe("DESeq2 差异分析");
	});
});

describe("Mark #19 — Vault deep content tidy modal & capability strip", () => {
	it("shows token estimate, Jev status, preflight clusters, and dispatches deep tidy SOP", async () => {
		const host = {
			getDecisionModelSettings: vi.fn(async () => ({
				enabled: true,
				apiKeySet: true,
				resolvedModel: "jev-1.14.0",
				points: { catalogClassify: true, turnRouting: true, routineScreening: true },
			})),
			createSession: vi.fn(async () => ({
				sessionId: "sess-tidy-1",
				cwd: "/lab/project",
				title: "Deep Tidy",
				updatedAt: Date.now(),
			})),
			prompt: vi.fn(async () => undefined),
			listSessions: vi.fn(async () => []),
		};
		vi.stubGlobal("pi", host);
		const onClose = vi.fn();

		render(
			<VaultDeepContentTidyModal
				docs={[
					{
						id: "rnaseq/tximport.md",
						ext: "MD",
						title: "tximport 定量笔记",
						meta: "MD",
						wikiIds: [],
						memoryIds: [],
						excerpt: "tximport summary",
					},
					{
						id: "rnaseq/deseq2.md",
						ext: "MD",
						title: "DESeq2 差异分析",
						meta: "MD",
						wikiIds: [],
						memoryIds: [],
						excerpt: "deseq2 summary",
					},
				]}
				cwd="/lab/project"
				onClose={onClose}
			/>,
		);

		const modal = screen.getByTestId("v2-kn-deep-tidy-modal");
		expect(modal.getAttribute("closedby")).toBe("any");
		await waitFor(() => expect(within(modal).getByText("Jev jev-1.14.0")).toBeTruthy());

		fireEvent.click(screen.getByTestId("v2-kn-deep-tidy-preview-btn"));
		expect(screen.getByTestId("v2-kn-deep-tidy-preview")).toBeTruthy();

		fireEvent.click(screen.getByTestId("v2-kn-deep-tidy-submit"));
		await waitFor(() => expect(host.createSession).toHaveBeenCalled());
		await waitFor(() =>
			expect(host.prompt).toHaveBeenCalledWith("sess-tidy-1", expect.stringContaining("Jev")),
		);
		expect(onClose).toHaveBeenCalled();
	});
});

describe("Mark #19 — Knowledge capability strip deep tidy entry", () => {
	it("renders 6th capability entry '深度内容整理' when vault is ready", async () => {
		const host = {
			knowledgeRead: vi.fn(async ({ query }: { query: string }) => {
				if (query === "overview")
					return {
						state: "bound",
						binding: { vaultId: "v1", label: "Lab Vault", vaultRoot: "/vault", revision: 1 },
						project: "project",
						index: { coverage: "ready", noteCount: 2 },
						recentNotes: [{ path: "a.md", title: "a.md", kind: "note" }],
					};
				if (query === "graph") return { nodes: [], edges: [], totalNotes: 2 };
				if (query === "recentByCategory") return { groups: {} };
				if (query === "recent") return { items: [{ path: "a.md", title: "a.md", kind: "note" }] };
				return { items: [] };
			}),
			memoryEntries: vi.fn(async () => ({
				projectAvailable: true,
				project: sampleMemories.slice(0, 2),
				global: sampleMemories.slice(2),
			})),
			listBots: vi.fn(async () => []),
			getResourceBriefs: vi.fn(async () => ({})),
			generateResourceBriefs: vi.fn(async () => ({ status: "unavailable" })),
			getDecisionModelSettings: vi.fn(async () => ({
				enabled: false,
				apiKeySet: false,
				points: { catalogClassify: false, turnRouting: false, routineScreening: false },
			})),
		};
		vi.stubGlobal("pi", host);

		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		const btn = await screen.findByTestId("v2-kn-cap-deep-tidy");
		expect(btn.textContent).toContain("深度内容整理");
		fireEvent.click(btn);
		expect(await screen.findByTestId("v2-kn-deep-tidy-modal")).toBeTruthy();
	});
});

describe("Mark #20 — Grouped memory view & consolidation modal", () => {
	it("groups memories by theme and builds a consolidation plan", () => {
		const groups = groupMemoriesByTheme(sampleMemories, false);
		expect(groups.some((g) => g.key === "bioinfo" && g.entries.length === 2)).toBe(true);
		expect(groups.some((g) => g.key === "preference" && g.entries.length === 1)).toBe(true);

		const plan = buildConsolidationPlan(sampleMemories, false);
		expect(plan.beforeCount).toBe(3);
		expect(plan.afterCount).toBe(2);
		expect(plan.candidates.length).toBe(1);
	});

	it("applies consolidation plan and saves an undo snapshot", async () => {
		const host = {
			memoryCreate: vi.fn(async () => ({
				ref: { layer: "project", kind: "file", file: "merged.md" },
				revisionId: 1,
			})),
			memoryDelete: vi.fn(async () => ({ revisionId: 2 })),
		};
		vi.stubGlobal("pi", host);
		const onApplied = vi.fn(async () => undefined);
		const onClose = vi.fn();

		render(
			<MemoryConsolidateModal
				entries={sampleMemories}
				cwd="/lab/project"
				onClose={onClose}
				onApplied={onApplied}
			/>,
		);

		const modal = screen.getByTestId("v2-kn-memory-consolidate-modal");
		expect(modal.getAttribute("closedby")).toBe("any");
		expect(within(modal).getByText(/整理前 3 条 → 归并后 2 条/)).toBeTruthy();

		fireEvent.click(screen.getByTestId("v2-kn-consolidate-apply-btn"));
		await waitFor(() => expect(host.memoryCreate).toHaveBeenCalledTimes(1));
		expect(host.memoryDelete).toHaveBeenCalledTimes(2);
		expect(loadConsolidationSnapshot()?.deletedInputs.length).toBe(2);
		expect(onApplied).toHaveBeenCalled();
	});
});
