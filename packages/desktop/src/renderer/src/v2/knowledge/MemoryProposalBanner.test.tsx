// @vitest-environment jsdom
import type { MemoryEntries, PendingMemoryProposal } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useToastsStore } from "../../stores/toasts";

const pi = {
	listPendingMemoryProposals: vi.fn<() => Promise<PendingMemoryProposal[]>>(),
	resolveDecisionOutcome: vi.fn(),
	memoryCreate: vi.fn(),
	memoryEntries: vi.fn<(cwd: string | null) => Promise<MemoryEntries>>(),
};

vi.mock("../../api", () => ({ getPi: () => pi }));

import { MemoryProposalBanner, usePendingProposalCount } from "./MemoryProposalBanner";

const PROPOSALS: PendingMemoryProposal[] = [
	{
		sessionId: "sess-1",
		cwd: "/work/rna",
		traceId: "memacc01-proposal-1",
		worthMemory: true,
		worthVault: false,
		createdAt: 1_700_000_000_000,
	},
	{
		sessionId: "sess-1",
		cwd: "/work/rna",
		traceId: "memrej02-proposal-2",
		worthMemory: false,
		worthVault: true,
		createdAt: 1_700_000_000_100,
		suggestedTitle: "仅知识库候选题",
		suggestedContent: "- 关键基因注释规则",
	},
];

function makeFileEntry(layer: "project" | "global", file: string) {
	return {
		ref: { layer, kind: "file" as const, file },
		layer,
		kind: "file" as const,
		title: "t",
		description: "d",
		body: "b",
		type: layer === "project" ? "project" : "user",
		author: "user",
		authorKind: "user" as const,
		claim: "judgment" as const,
		legacy: false,
		reviewAs: "judgment" as const,
		externallyModified: false,
		userEdited: false,
	};
}

function firstProposal() {
	const proposal = PROPOSALS.at(0);
	if (!proposal) throw new Error("Expected a memory proposal fixture");
	return proposal;
}

function ProposalCounterProbe({ cwd }: { cwd: string }) {
	const count = usePendingProposalCount(cwd);
	return (
		<>
			<span data-testid="proposal-count-probe">{count}</span>
			<MemoryProposalBanner cwd={cwd} />
		</>
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	useToastsStore.setState({ toasts: [] });
	pi.listPendingMemoryProposals.mockResolvedValue(PROPOSALS);
	pi.resolveDecisionOutcome.mockResolvedValue({ recorded: true });
	pi.memoryCreate.mockImplementation(async (_cwd: string | null, input: { layer: "project" | "global" }) => ({
		ref: { layer: input.layer, kind: "file", file: `${input.layer}_saved.md` },
	}));
	pi.memoryEntries.mockImplementation(async (cwd: string | null) => ({
		projectAvailable: Boolean(cwd),
		project: cwd ? [makeFileEntry("project", "project_saved.md")] : null,
		global: [makeFileEntry("global", "global_saved.md")],
	}));
});

afterEach(() => cleanup());

describe("MemoryProposalBanner dual accept & readback", () => {
	it("saves kind=file to project memory with readback verification and records accepted outcome", async () => {
		const onAccepted = vi.fn();
		render(<MemoryProposalBanner cwd="/work/rna" onAccepted={onAccepted} />);

		fireEvent.click(await screen.findByTestId("memory-proposal-accept-project-memacc01"));

		await waitFor(() =>
			expect(pi.memoryCreate).toHaveBeenCalledWith(
				"/work/rna",
				expect.objectContaining({
					layer: "project",
					kind: "file",
					type: "project",
					claim: "judgment",
					sources: [{ kind: "note", ref: "session:sess-1" }],
				}),
			),
		);
		expect(pi.memoryEntries).toHaveBeenCalledWith("/work/rna");
		expect(pi.resolveDecisionOutcome).toHaveBeenCalledWith({
			question: "memory-write-gate.v1",
			traceId: "memacc01-proposal-1",
			userAction: "accepted",
		});
		expect(onAccepted).toHaveBeenCalledTimes(1);
	});

	it("saves worthVault-only proposal to global memory (no silent skip) and verifies readback", async () => {
		pi.listPendingMemoryProposals.mockResolvedValue(PROPOSALS.slice(1));
		render(<MemoryProposalBanner cwd="/work/rna" />);

		fireEvent.click(await screen.findByTestId("memory-proposal-accept-global-memrej02"));

		await waitFor(() =>
			expect(pi.memoryCreate).toHaveBeenCalledWith(
				null,
				expect.objectContaining({
					layer: "global",
					kind: "file",
					type: "user",
					title: "仅知识库候选题",
					body: "- 关键基因注释规则",
				}),
			),
		);
		expect(pi.memoryEntries).toHaveBeenCalledWith(null);
		expect(pi.resolveDecisionOutcome).toHaveBeenCalledWith({
			question: "memory-write-gate.v1",
			traceId: "memrej02-proposal-2",
			userAction: "accepted",
		});
	});
});

describe("MemoryProposalBanner readback failure & dismiss", () => {
	it("blocks accepted outcome and shows error toast when readback does not find the written file", async () => {
		pi.listPendingMemoryProposals.mockResolvedValue(PROPOSALS.slice(0, 1));
		pi.memoryEntries.mockResolvedValueOnce({ projectAvailable: true, project: [], global: [] });
		render(<MemoryProposalBanner cwd="/work/rna" />);

		fireEvent.click(await screen.findByTestId("memory-proposal-accept-project-memacc01"));

		await waitFor(() => expect(pi.memoryEntries).toHaveBeenCalledTimes(1));
		expect(pi.resolveDecisionOutcome).not.toHaveBeenCalled();
		expect(screen.getByTestId("memory-proposal-card-memacc01")).toBeTruthy();
		expect(useToastsStore.getState().toasts.some((item) => item.severity === "error")).toBe(true);
	});

	it("records rejected outcome without writing memory when user dismisses", async () => {
		pi.listPendingMemoryProposals.mockResolvedValue(PROPOSALS.slice(1));
		render(<MemoryProposalBanner cwd="/work/rna" />);

		fireEvent.click(await screen.findByTestId("memory-proposal-reject-memrej02"));

		await waitFor(() =>
			expect(pi.resolveDecisionOutcome).toHaveBeenCalledWith({
				question: "memory-write-gate.v1",
				traceId: "memrej02-proposal-2",
				userAction: "rejected",
			}),
		);
		expect(pi.memoryCreate).not.toHaveBeenCalled();
		expect(screen.queryByTestId("memory-proposal-list")).toBeNull();
	});

	it("keeps usePendingProposalCount in sync when a proposal is dismissed", async () => {
		let remaining = PROPOSALS.slice(1);
		pi.listPendingMemoryProposals.mockImplementation(async () => remaining);
		pi.resolveDecisionOutcome.mockImplementation(async () => {
			remaining = [];
			return { recorded: true };
		});
		render(<ProposalCounterProbe cwd="/work/rna" />);
		await waitFor(() => expect(screen.getByTestId("proposal-count-probe").textContent).toBe("1"));
		fireEvent.click(await screen.findByTestId("memory-proposal-reject-memrej02"));
		await waitFor(() => expect(screen.getByTestId("proposal-count-probe").textContent).toBe("0"));
	});
});

describe("MemoryProposalBanner compact, daily space & isolated classes", () => {
	it("shows only Save to global in daily space or without project cwd", async () => {
		pi.listPendingMemoryProposals.mockResolvedValue([
			{
				sessionId: "sess-daily",
				cwd: "",
				traceId: "memday01-daily",
				worthMemory: true,
				worthVault: false,
				createdAt: 1_700_000_000_250,
				suggestedTitle: "全局写作习惯",
				suggestedContent: "- 结论先行",
			},
		]);
		render(<MemoryProposalBanner cwd={null} />);

		expect(await screen.findByTestId("memory-proposal-accept-global-memday01")).toBeTruthy();
		expect(screen.queryByTestId("memory-proposal-accept-project-memday01")).toBeNull();
	});

	it("renders isolated v2-mem-proposal-* classes and compact layout in narrow right rail", async () => {
		pi.listPendingMemoryProposals.mockResolvedValue([
			{
				sessionId: "sess-narrow",
				cwd: "/work/rna",
				traceId: "memcmp01-narrow-card",
				worthMemory: true,
				worthVault: false,
				createdAt: 1_700_000_000_300,
				suggestedTitle: "右栏窄屏记忆提案",
				suggestedContent: "- 结论一\n- 结论二",
			},
		]);
		render(<MemoryProposalBanner cwd="/work/rna" compact />);

		const card = await screen.findByTestId("memory-proposal-card-memcmp01");
		expect(card.className).toContain("v2-mem-proposal-card");
		expect(card.className).toContain("is-compact");
		expect(screen.getByTestId("memory-proposal-list").dataset.compact).toBe("true");
		expect(screen.getByTestId("memory-proposal-title-memcmp01").className).not.toContain("v2-proposal-title");
		expect(screen.getByTestId("memory-proposal-preview-memcmp01").className).not.toContain(
			"v2-proposal-preview",
		);
	});

	it("keeps 10+ compact proposals capped until the user expands the list", async () => {
		pi.listPendingMemoryProposals.mockResolvedValue(
			Array.from({ length: 11 }, (_, index) => ({
				...firstProposal(),
				traceId: `memlong${String(index).padStart(2, "0")}-proposal`,
			})),
		);
		render(<MemoryProposalBanner cwd="/work/rna" compact />);
		await screen.findByTestId("memory-proposal-list");
		expect(screen.getAllByTestId(/^memory-proposal-card-/u)).toHaveLength(3);
		const toggleButton = screen.getByTestId("memory-proposal-toggle-all");
		expect(toggleButton.textContent).toContain("8");
		fireEvent.click(toggleButton);
		expect(screen.getAllByTestId(/^memory-proposal-card-/u)).toHaveLength(11);
		expect(screen.getByTestId("memory-proposal-list").dataset.expanded).toBe("true");
	});
});

describe("MemoryProposalBanner detail modal preview & edit", () => {
	it("opens detail modal on card click or Enter key and renders full Markdown content", async () => {
		const fullBody = [
			"### 核心结论",
			"- 所有 ATAC-seq 文库要求 FRiP >= 0.25 且 TSS enrichment >= 6。",
			"- 低于阈值的样本需在 QC 报告中标红并复测。",
		].join("\n");
		pi.listPendingMemoryProposals.mockResolvedValue([
			{
				sessionId: "sess-1",
				cwd: "/work/rna",
				traceId: "memdet01-detail-modal",
				worthMemory: true,
				worthVault: true,
				createdAt: 1_700_000_000_400,
				suggestedTitle: "ATAC-seq QC 硬性门槛",
				suggestedContent: fullBody,
			},
		]);
		render(<MemoryProposalBanner cwd="/work/rna" compact />);

		const trigger = await screen.findByTestId("memory-proposal-open-memdet01");
		expect(trigger.tagName).toBe("BUTTON");
		fireEvent.click(trigger);

		const modal = await screen.findByTestId("memory-proposal-detail-modal-memdet01");
		expect(modal).toBeTruthy();
		expect(screen.getByTestId("memory-proposal-detail-title").textContent).toBe("ATAC-seq QC 硬性门槛");
		expect(screen.getByTestId("memory-proposal-detail-preview").textContent).toContain("TSS enrichment >= 6");
	});
});

describe("MemoryProposalBanner detail modal edit & dismiss", () => {
	it("allows editing title and body in modal before accepting to project memory with readback", async () => {
		pi.listPendingMemoryProposals.mockResolvedValue(PROPOSALS.slice(1));
		const onAccepted = vi.fn();
		render(<MemoryProposalBanner cwd="/work/rna" onAccepted={onAccepted} />);

		fireEvent.click(await screen.findByTestId("memory-proposal-detail-memrej02"));
		expect(await screen.findByTestId("memory-proposal-detail-modal-memrej02")).toBeTruthy();

		// jsdom 不实现 showModal 的 Top Layer 可访问树：用 hidden 查找；文案按当前语言（en/zh）匹配
		fireEvent.click(screen.getByRole("button", { name: /^(Edit|编辑)$/u, hidden: true }));
		fireEvent.change(screen.getByTestId("memory-proposal-edit-title"), {
			target: { value: "修订后的基因注释规范" },
		});
		fireEvent.change(screen.getByTestId("memory-proposal-edit-content"), {
			target: { value: "- 优先使用 GENCODE v45 注释\n- 保留外显子级计数用于剪接分析" },
		});
		fireEvent.click(screen.getByTestId("memory-proposal-detail-accept-project-memrej02"));

		await waitFor(() =>
			expect(pi.memoryCreate).toHaveBeenCalledWith(
				"/work/rna",
				expect.objectContaining({
					layer: "project",
					kind: "file",
					title: "修订后的基因注释规范",
					body: "- 优先使用 GENCODE v45 注释\n- 保留外显子级计数用于剪接分析",
				}),
			),
		);
		expect(pi.memoryEntries).toHaveBeenCalledWith("/work/rna");
		expect(pi.resolveDecisionOutcome).toHaveBeenCalledWith({
			question: "memory-write-gate.v1",
			traceId: "memrej02-proposal-2",
			userAction: "accepted",
		});
		expect(onAccepted).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(screen.queryByTestId("memory-proposal-detail-modal-memrej02")).toBeNull());
	});

	it("dismisses proposal from detail modal, closes modal, and updates pending count", async () => {
		let remaining = PROPOSALS.slice(1);
		pi.listPendingMemoryProposals.mockImplementation(async () => remaining);
		pi.resolveDecisionOutcome.mockImplementation(async () => {
			remaining = [];
			return { recorded: true };
		});
		render(<ProposalCounterProbe cwd="/work/rna" />);

		await waitFor(() => expect(screen.getByTestId("proposal-count-probe").textContent).toBe("1"));
		fireEvent.click(await screen.findByTestId("memory-proposal-open-memrej02"));
		fireEvent.click(await screen.findByTestId("memory-proposal-detail-reject-memrej02"));

		await waitFor(() => expect(screen.getByTestId("proposal-count-probe").textContent).toBe("0"));
		expect(screen.queryByTestId("memory-proposal-detail-modal-memrej02")).toBeNull();
		expect(pi.memoryCreate).not.toHaveBeenCalled();
	});
});
