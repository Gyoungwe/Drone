// @vitest-environment jsdom
import type { MemoryEntries, PendingMemoryProposal } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { openKnowledgeFor, useKnowledgeStore } from "../../stores/knowledge";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { KnowledgeMemoryView } from "./KnowledgeMemoryView";

function createHostMock(proposals: PendingMemoryProposal[] = []) {
	return {
		knowledgeRead: vi.fn(async (req: { query: string; cwd?: string }) => {
			if (req.query === "overview") return { binding: null, project: null, index: null };
			return { items: [] };
		}),
		memoryEntries: vi.fn(
			async (cwd: string | null): Promise<MemoryEntries> => ({
				projectAvailable: Boolean(cwd),
				project: cwd ? [] : null,
				global: [],
			}),
		),
		listPendingMemoryProposals: vi.fn(async () => proposals),
		listBots: vi.fn(async () => []),
	};
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: "/work/recent-chat-proj", sessions: [] });
	useProjectsStore.setState({ addedProjects: ["/work/proj-a", "/work/proj-b"], allSessions: [] });
	useKnowledgeStore.setState({ note: null, targetCwd: null, targetLayer: null });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("KnowledgeMemoryView explicit project scope (#10)", () => {
	it("defaults to All/Global when opened directly without silently binding recent session cwd", async () => {
		const pi = createHostMock();
		vi.stubGlobal("pi", pi);

		render(<KnowledgeMemoryView />);

		await waitFor(() => expect(pi.knowledgeRead).toHaveBeenCalled());
		expect(pi.knowledgeRead).toHaveBeenCalledWith({ query: "overview" });
		expect(pi.memoryEntries).toHaveBeenCalledWith(null);

		const select = within(screen.getByTestId("v2-kn-scope-select")).getByRole(
			"combobox",
		) as HTMLSelectElement;
		expect(select.value).toBe("");

		fireEvent.change(select, { target: { value: "/work/proj-a" } });
		await waitFor(() => expect(useKnowledgeStore.getState().targetCwd).toBe("/work/proj-a"));
		await waitFor(() => expect(pi.memoryEntries).toHaveBeenCalledWith("/work/proj-a"));

		fireEvent.change(select, { target: { value: "" } });
		await waitFor(() => expect(useKnowledgeStore.getState().targetCwd).toBeNull());
	});

	it("preselects the project when opened via openKnowledgeFor(cwd, layer)", async () => {
		const pi = createHostMock();
		vi.stubGlobal("pi", pi);
		openKnowledgeFor("/work/proj-b", "memory");

		render(<KnowledgeMemoryView initialLayer="memory" />);

		const select = within(screen.getByTestId("v2-kn-scope-select")).getByRole(
			"combobox",
		) as HTMLSelectElement;
		expect(select.value).toBe("/work/proj-b");
		await waitFor(() => expect(pi.memoryEntries).toHaveBeenCalledWith("/work/proj-b"));
	});
});

describe("KnowledgeMemoryView right-pane memory proposals (#11)", () => {
	it("renders pending memory proposals inside the right Inspector and hides empty state when proposals exist", async () => {
		const pi = createHostMock([
			{
				sessionId: "sess-1",
				cwd: "",
				traceId: "prop11aa-right-pane",
				worthMemory: true,
				worthVault: false,
				createdAt: 1_700_000_000_000,
				suggestedTitle: "右栏沉淀提案标题",
				suggestedContent: "- 仅在右栏展示，不占主栏",
			},
		]);
		vi.stubGlobal("pi", pi);

		render(<KnowledgeMemoryView initialLayer="memory" />);

		// Narrow viewport starts with side rail collapsed: proposals are not in main column, and shortcut button opens right rail
		expect(screen.queryByTestId("memory-proposal-card-prop11aa")).toBeNull();
		const openBtn = await screen.findByTestId("v2-kn-memory-proposals-btn");
		fireEvent.click(openBtn);

		const inspectorProposals = await screen.findByTestId("v2-kn-inspector-proposals");
		await waitFor(() =>
			expect(within(inspectorProposals).getByTestId("memory-proposal-card-prop11aa")).toBeTruthy(),
		);
		expect(screen.getAllByTestId("memory-proposal-card-prop11aa")).toHaveLength(1);
		expect(screen.queryByTestId("v2-kn-mem-empty")).toBeNull();
	});
});
