// @vitest-environment jsdom
import type { BotProposalDetails } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pi = {
	createBotFromProposal: vi.fn(),
	listBots: vi.fn().mockResolvedValue([]),
	resolveDecisionOutcome: vi.fn().mockResolvedValue({ recorded: true }),
};

vi.mock("../../api", () => ({ getPi: () => pi }));

import { useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { BotProposalCard } from "./BotProposalCard";

const PROPOSAL: BotProposalDetails = {
	v: 1,
	kind: "bot-proposal",
	draft: {
		id: "sc-qc",
		name: "单细胞质控助手",
		description: "负责 scRNA-seq 质控过滤与双细胞检测",
		tools: ["read", "grep", "bash"],
		skills: ["differential-expression"],
		extensions: [],
		memory: "project",
		memoryAccess: { project: "readwrite", global: "read" },
		permission: "ask",
		calls: ["review"],
		avatar: "beetle",
		body: "# 单细胞质控助手\n\n严格校验线粒体比例与基因数分布。",
	},
	markdown: "---\nname: 单细胞质控助手\nid: sc-qc\n---\n# 单细胞质控助手",
	targetPath: "~/.pi/agent/agents/sc-qc.md",
	conflicts: [],
};

beforeEach(() => {
	vi.clearAllMocks();
	useBotsStore.setState({ rows: [], loaded: true, loading: false, error: null, selectedKey: null });
	useSessionsStore.setState({ cwd: "/work/sc", sessions: [], activeSessionId: null });
});

afterEach(() => cleanup());

const SAVED_BOT = {
	id: "sc-qc",
	name: "单细胞质控助手",
	description: PROPOSAL.draft.description,
	source: "user",
	approval: "approved",
	confirmedBefore: true,
	state: "ready",
	issues: [],
	tools: PROPOSAL.draft.tools,
	enabled: true,
	memoryAccess: { global: "read", project: "readwrite" },
	permission: "ask",
	schedule: [],
	playbooks: [],
	working: false,
	main: false,
	overridesBuiltin: false,
	prompt: PROPOSAL.draft.body,
};

describe("B4b BotProposalCard", () => {
	it("renders draft metadata, toggles markdown preview, and calls createBotFromProposal", async () => {
		pi.createBotFromProposal.mockResolvedValue(SAVED_BOT);

		render(<BotProposalCard details={PROPOSAL} />);
		expect(screen.getByTestId("bot-proposal-card").textContent).toContain("单细胞质控助手");

		fireEvent.click(screen.getByRole("button", { name: /预览|Preview/ }));
		expect(screen.getByTestId("bot-proposal-preview").textContent).toContain("id: sc-qc");

		fireEvent.click(screen.getByTestId("bot-proposal-create"));
		await waitFor(() =>
			expect(pi.createBotFromProposal).toHaveBeenCalledWith({
				draft: PROPOSAL.draft,
				overwrite: false,
			}),
		);
		expect(await screen.findByTestId("bot-proposal-created")).toBeTruthy();
		expect(pi.resolveDecisionOutcome).not.toHaveBeenCalled();
	});

	it("reports bot-dispatch.v1 outcome when traceId is present on accept and reject", async () => {
		pi.createBotFromProposal.mockResolvedValue(SAVED_BOT);

		const { unmount } = render(<BotProposalCard details={{ ...PROPOSAL, traceId: "trace-bot-accept" }} />);
		fireEvent.click(screen.getByTestId("bot-proposal-create"));
		await waitFor(() =>
			expect(pi.resolveDecisionOutcome).toHaveBeenCalledWith({
				question: "bot-dispatch.v1",
				traceId: "trace-bot-accept",
				userAction: "accepted",
			}),
		);
		unmount();

		vi.clearAllMocks();
		render(<BotProposalCard details={{ ...PROPOSAL, traceId: "trace-bot-reject" }} />);
		fireEvent.click(screen.getByTestId("bot-proposal-reject"));
		expect(screen.getByTestId("bot-proposal-rejected")).toBeTruthy();
		expect(pi.resolveDecisionOutcome).toHaveBeenCalledWith({
			question: "bot-dispatch.v1",
			traceId: "trace-bot-reject",
			userAction: "rejected",
		});
	});
});

describe("B4b BotProposalCard concurrency & failure guards", () => {
	it("prevents same-tick create+reject and double-reject races", async () => {
		let resolveCreate!: (v: unknown) => void;
		pi.createBotFromProposal.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveCreate = resolve;
				}),
		);
		const first = render(<BotProposalCard details={{ ...PROPOSAL, traceId: "trace-race-1" }} />);
		fireEvent.click(screen.getByTestId("bot-proposal-create"));
		fireEvent.click(screen.getByTestId("bot-proposal-reject"));
		expect(pi.resolveDecisionOutcome).not.toHaveBeenCalled();
		resolveCreate(SAVED_BOT);
		await waitFor(() => expect(screen.getByTestId("bot-proposal-created")).toBeTruthy());
		expect(pi.resolveDecisionOutcome).toHaveBeenCalledTimes(1);
		expect(pi.resolveDecisionOutcome).toHaveBeenCalledWith({
			question: "bot-dispatch.v1",
			traceId: "trace-race-1",
			userAction: "accepted",
		});
		first.unmount();

		vi.clearAllMocks();
		render(<BotProposalCard details={{ ...PROPOSAL, traceId: "trace-race-2" }} />);
		const rejectBtn = screen.getByTestId("bot-proposal-reject");
		fireEvent.click(rejectBtn);
		fireEvent.click(rejectBtn);
		expect(pi.resolveDecisionOutcome).toHaveBeenCalledTimes(1);
	});

	it("skips outcome reporting when createBotFromProposal fails and keeps reject available", async () => {
		pi.createBotFromProposal.mockRejectedValueOnce(new Error("write failed"));
		render(<BotProposalCard details={{ ...PROPOSAL, traceId: "trace-fail-1" }} />);
		fireEvent.click(screen.getByTestId("bot-proposal-create"));
		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(pi.resolveDecisionOutcome).not.toHaveBeenCalled();
		fireEvent.click(screen.getByTestId("bot-proposal-reject"));
		expect(pi.resolveDecisionOutcome).toHaveBeenCalledWith({
			question: "bot-dispatch.v1",
			traceId: "trace-fail-1",
			userAction: "rejected",
		});
	});
});
