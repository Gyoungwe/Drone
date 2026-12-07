// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { VaultHistoryTab } from "./VaultHistoryTab";
import { VaultPostBindModal } from "./VaultPostBindModal";
import { VaultTidyReviewModal } from "./VaultTidyReviewModal";

function setupEnv() {
	if (typeof HTMLDialogElement !== "undefined") {
		HTMLDialogElement.prototype.showModal ??= function showModal() {
			this.setAttribute("open", "");
		};
		HTMLDialogElement.prototype.close ??= function close() {
			this.removeAttribute("open");
		};
	}
	useI18nStore.setState({ language: "zh" });
	useSessionsStore.setState({ cwd: "/work/lab" } as never);
}

function installHistoryPi() {
	const pi = {
		knowledgeRead: vi.fn(async ({ query }: { query: string }) => {
			if (query === "overview") return { state: "unconfigured", binding: null, recentNotes: [] };
			if (query === "tidyHistory") {
				return [
					{
						id: "batch-modeb-real",
						kind: "text",
						createdAt: 1700000002000,
						items: [{ path: "Wiki/TOX.md", status: "applied", beforeHash: "" }],
					},
					{
						id: "batch-modeb-undone",
						kind: "mode-b",
						createdAt: 1700000001000,
						undoneAt: 1700000001500,
						items: [{ path: "Wiki/Old.md", status: "undone", beforeHash: "" }],
					},
					{
						id: "batch-tidy-normal",
						kind: "text",
						createdAt: 1700000000000,
						items: [{ path: "Wiki/Note.md", status: "applied", beforeHash: "sha256-real" }],
					},
				];
			}
			if (query === "reviewHistory") return { items: [] };
			return {};
		}),
		knowledgeAct: vi.fn(async () => ({ ok: true })),
	};
	Object.defineProperty(window, "pi", { value: pi, configurable: true, writable: true });
	return pi;
}

describe("T863 Mode B Modals & History Integration", () => {
	beforeEach(setupEnv);
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("exposes Mode B option in VaultPostBindModal and 4 concise tabs in VaultTidyReviewModal", async () => {
		installHistoryPi();
		const onEnterModeB = vi.fn();
		const { unmount } = render(
			<VaultPostBindModal
				vaultPath="/old-vault"
				onClose={vi.fn()}
				onMutated={vi.fn()}
				onEnterTidy={vi.fn()}
				onEnterModeB={onEnterModeB}
			/>,
		);
		fireEvent.click(screen.getByTestId("v2-kn-post-bind-opt-mode-b"));
		fireEvent.click(screen.getByTestId("v2-kn-post-bind-confirm"));
		expect(onEnterModeB).toHaveBeenCalledTimes(1);
		unmount();

		render(
			<VaultTidyReviewModal
				onClose={vi.fn()}
				onMutated={vi.fn()}
				onOpenBind={vi.fn()}
				initialTab="mode-b"
				initialSourceVault="/old-vault"
			/>,
		);
		await waitFor(() => expect(screen.getByTestId("v2-kn-modeb-tab")).toBeTruthy());
		expect(screen.getAllByRole("tab").map((el) => el.textContent?.trim())).toEqual([
			"整理与体检",
			"模式 B 迁移",
			"Wiki 审核",
			"变更历史",
		]);
	});

	it("dispatches modeBUndo for real pi-knowledge Mode B batches and disables undoneAt entries", async () => {
		const pi = installHistoryPi();
		render(<VaultHistoryTab revision={7} cwd="/work/lab" onMutated={vi.fn()} />);
		await waitFor(() => expect(screen.getByTestId("v2-kn-undo-batch-modeb-real")).toBeTruthy());
		expect((screen.getByTestId("v2-kn-undo-batch-modeb-undone") as HTMLButtonElement).disabled).toBe(true);

		fireEvent.click(screen.getByTestId("v2-kn-undo-batch-modeb-real"));
		await waitFor(() =>
			expect(pi.knowledgeAct).toHaveBeenCalledWith(
				expect.objectContaining({
					action: "modeBUndo",
					input: { revision: 7, batchId: "batch-modeb-real" },
				}),
			),
		);

		fireEvent.click(screen.getByTestId("v2-kn-undo-batch-tidy-normal"));
		await waitFor(() =>
			expect(pi.knowledgeAct).toHaveBeenCalledWith(
				expect.objectContaining({
					action: "tidyUndo",
					input: { revision: 7, batchId: "batch-tidy-normal" },
				}),
			),
		);
	});
});
