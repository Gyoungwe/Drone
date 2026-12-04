// @vitest-environment jsdom
import type { BotProposalDetails } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.stubGlobal("React", React);

const pi = {
	createBotFromProposal: vi.fn(),
	listBots: vi.fn().mockResolvedValue([]),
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

describe("B4b BotProposalCard", () => {
	it("renders draft metadata, toggles markdown preview, and calls createBotFromProposal", async () => {
		pi.createBotFromProposal.mockResolvedValue({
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
		});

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
	});
});
