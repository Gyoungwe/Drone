// @vitest-environment jsdom
import type { PendingMemoryProposal } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pi = {
	listPendingMemoryProposals: vi.fn<() => Promise<PendingMemoryProposal[]>>(),
	resolveDecisionOutcome: vi.fn(),
	memoryCreate: vi.fn(),
};

vi.mock("../../api", () => ({ getPi: () => pi }));

import { MemoryProposalBanner } from "./MemoryProposalBanner";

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
		worthMemory: true,
		worthVault: true,
		createdAt: 1_700_000_000_100,
	},
];

beforeEach(() => {
	vi.clearAllMocks();
	pi.listPendingMemoryProposals.mockResolvedValue(PROPOSALS);
	pi.resolveDecisionOutcome.mockResolvedValue({ recorded: true });
	pi.memoryCreate.mockResolvedValue({ ref: { layer: "project", kind: "observation", id: 1 } });
});

afterEach(() => cleanup());

describe("MemoryProposalBanner", () => {
	it("persists memory and records accepted outcome when user accepts", async () => {
		const onAccepted = vi.fn();
		render(<MemoryProposalBanner cwd="/work/rna" onAccepted={onAccepted} />);

		const acceptBtn = await screen.findByTestId("memory-proposal-accept-memacc01");
		fireEvent.click(acceptBtn);

		await waitFor(() =>
			expect(pi.memoryCreate).toHaveBeenCalledWith(
				"/work/rna",
				expect.objectContaining({ layer: "project", kind: "note", claim: "judgment" }),
			),
		);
		expect(pi.resolveDecisionOutcome).toHaveBeenCalledWith({
			question: "memory-write-gate.v1",
			traceId: "memacc01-proposal-1",
			userAction: "accepted",
		});
		expect(onAccepted).toHaveBeenCalledTimes(1);
	});

	it("records rejected outcome without writing memory or vault when user dismisses", async () => {
		pi.listPendingMemoryProposals.mockResolvedValue(PROPOSALS.slice(1));
		render(<MemoryProposalBanner cwd="/work/rna" />);

		const rejectBtn = await screen.findByTestId("memory-proposal-reject-memrej02");
		fireEvent.click(rejectBtn);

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

	it("previews suggestedTitle/suggestedContent and persists them when accepted", async () => {
		pi.listPendingMemoryProposals.mockResolvedValue([
			{
				sessionId: "sess-real",
				cwd: "/work/rna",
				traceId: "memreal1-proposal-3",
				worthMemory: true,
				worthVault: false,
				createdAt: 1_700_000_000_200,
				suggestedTitle: "单细胞绘图字体与 DPI 约定",
				suggestedContent: "所有 Nature 风格多面板图统一使用 Helvetica 7pt，导出 300 DPI PDF。",
			},
		]);
		render(<MemoryProposalBanner cwd="/work/rna" />);

		expect((await screen.findByTestId("memory-proposal-title-memreal1")).textContent).toBe(
			"单细胞绘图字体与 DPI 约定",
		);
		expect(screen.getByTestId("memory-proposal-title-memreal1").className).toContain("v2-mem-proposal-title");
		expect(screen.getByTestId("memory-proposal-preview-memreal1").className).toContain(
			"v2-mem-proposal-preview",
		);
		expect(screen.getByTestId("memory-proposal-preview-memreal1").textContent).toContain("Helvetica 7pt");

		fireEvent.click(screen.getByTestId("memory-proposal-accept-memreal1"));
		await waitFor(() =>
			expect(pi.memoryCreate).toHaveBeenCalledWith(
				"/work/rna",
				expect.objectContaining({
					title: "单细胞绘图字体与 DPI 约定",
					body: "所有 Nature 风格多面板图统一使用 Helvetica 7pt，导出 300 DPI PDF。",
				}),
			),
		);
	});
});

describe("MemoryProposalBanner compact & isolated classes", () => {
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
});

describe("MemoryProposalBanner concurrency & failure rollback", () => {
	it("blocks same-tick double-click and accept+dismiss re-entrancy so memoryCreate runs only once", async () => {
		let resolveCreate!: (v: unknown) => void;
		pi.memoryCreate.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveCreate = resolve;
				}),
		);
		render(<MemoryProposalBanner cwd="/work/rna" />);

		const acceptBtn = await screen.findByTestId("memory-proposal-accept-memacc01");
		const rejectBtn = screen.getByTestId("memory-proposal-reject-memacc01");
		fireEvent.click(acceptBtn);
		fireEvent.click(acceptBtn);
		fireEvent.click(rejectBtn);

		expect(pi.memoryCreate).toHaveBeenCalledTimes(1);
		resolveCreate({ ref: { layer: "project", kind: "observation", id: 1 } });

		await waitFor(() => expect(pi.resolveDecisionOutcome).toHaveBeenCalledTimes(1));
		expect(pi.resolveDecisionOutcome).toHaveBeenCalledWith({
			question: "memory-write-gate.v1",
			traceId: "memacc01-proposal-1",
			userAction: "accepted",
		});
	});

	it("keeps proposal and skips resolveDecisionOutcome when memoryCreate throws, and avoids duplicate write on retry", async () => {
		pi.listPendingMemoryProposals.mockResolvedValue(PROPOSALS.slice(0, 1));
		pi.memoryCreate.mockRejectedValueOnce(new Error("disk full"));
		render(<MemoryProposalBanner cwd="/work/rna" />);

		const acceptBtn = await screen.findByTestId("memory-proposal-accept-memacc01");
		fireEvent.click(acceptBtn);

		await waitFor(() => expect(pi.memoryCreate).toHaveBeenCalledTimes(1));
		await waitFor(() => expect((acceptBtn as HTMLButtonElement).disabled).toBe(false));
		expect(pi.resolveDecisionOutcome).not.toHaveBeenCalled();
		expect(screen.getByTestId("memory-proposal-card-memacc01")).toBeTruthy();

		// Retry: memoryCreate succeeds, resolveDecisionOutcome fails once, then final retry must not write twice
		pi.memoryCreate.mockResolvedValueOnce({ ref: { layer: "project", kind: "observation", id: 2 } });
		pi.resolveDecisionOutcome.mockRejectedValueOnce(new Error("corpus busy"));
		fireEvent.click(acceptBtn);

		await waitFor(() => expect(pi.resolveDecisionOutcome).toHaveBeenCalledTimes(1));
		await waitFor(() => expect((acceptBtn as HTMLButtonElement).disabled).toBe(false));
		expect(screen.getByTestId("memory-proposal-card-memacc01")).toBeTruthy();

		pi.resolveDecisionOutcome.mockResolvedValueOnce({ recorded: true });
		fireEvent.click(acceptBtn);

		await waitFor(() => expect(screen.queryByTestId("memory-proposal-list")).toBeNull());
		expect(pi.memoryCreate).toHaveBeenCalledTimes(2);
		expect(pi.resolveDecisionOutcome).toHaveBeenCalledTimes(2);
	});
});
