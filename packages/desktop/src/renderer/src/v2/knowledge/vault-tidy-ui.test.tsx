// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useUiStore } from "../../stores/ui";
import { KnowledgeMemoryView } from "./KnowledgeMemoryView";
import { VaultTidyReviewModal } from "./VaultTidyReviewModal";

vi.stubGlobal("React", React);

const SAMPLE_DIFF = [
	"--- a/Notes/experiment.md",
	"+++ b/Notes/experiment.md",
	"@@ -1,3 +1,5 @@",
	"+---",
	"+title: Experiment A",
	"+---",
	"-# experiment",
	"+# Experiment A",
].join("\n");

function installBasePi(overrides: Record<string, unknown> = {}) {
	const pi = {
		knowledgeRead: vi.fn(async ({ query }: { query: string }) => {
			if (query === "overview")
				return { state: "unconfigured", binding: null, project: null, index: null, recentNotes: [] };
			if (query === "reviews") return { items: [] };
			if (query === "tidyPlans") return [];
			if (query === "tidyHistory") return [];
			if (query === "reviewHistory") return { items: [] };
			return {};
		}),
		knowledgeAct: vi.fn(async ({ action }: { action: string }) => {
			if (action === "initSkeleton") {
				return {
					vaultRoot: "/tmp/demo-vault",
					dryRun: true,
					createdCount: 2,
					keptCount: 1,
					items: [
						{ path: "Home.md", status: "exists", previewContent: "# Home" },
						{
							path: "Wiki/Index.md",
							status: "will-create",
							previewContent: "# Wiki Index\n<!-- pi-agent:managed:start -->",
						},
					],
				};
			}
			return { ok: true };
		}),
		getKnowledgeVaultConfig: vi.fn(async () => ({
			vault: null,
			enabled: false,
			profile: "hybrid",
			reviewMode: "automatic",
		})),
		saveKnowledgeVaultConfig: vi.fn(async (cfg: unknown) => cfg),
		formalKnowledgeVault: vi.fn(async () => null),
		pickDirectory: vi.fn(async () => "/tmp/demo-vault"),
		memoryEntries: vi.fn(async () => ({ items: [] })),
		listBots: vi.fn(async () => []),
		...overrides,
	};
	Object.defineProperty(window, "pi", { value: pi, configurable: true, writable: true });
	return pi;
}

describe("Knowledge Vault Onboarding & Tidy Diff UI (T818)", () => {
	beforeEach(() => {
		if (typeof HTMLDialogElement !== "undefined") {
			HTMLDialogElement.prototype.showModal ??= function showModal() {
				this.setAttribute("open", "");
			};
			HTMLDialogElement.prototype.close ??= function close() {
				this.removeAttribute("open");
			};
		}
		useI18nStore.setState({ language: "zh" });
		useSessionsStore.setState({ cwd: "/work/demo" } as never);
	});

	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("renders VaultOnboardingCard when unconfigured and opens bind modal with skeleton preview", async () => {
		const pi = installBasePi();
		render(<KnowledgeMemoryView initialLayer="knowledge" />);
		await waitFor(() => expect(screen.getByTestId("v2-kn-vault-onboarding")).toBeTruthy());
		expect(screen.getByTestId("v2-kn-head-bind-btn")).toBeTruthy();
		expect(screen.getByTestId("v2-kn-head-tidy-btn")).toBeTruthy();

		fireEvent.click(screen.getByTestId("v2-kn-onboard-bind-btn"));
		await waitFor(() => expect(screen.getByTestId("v2-kn-bind-modal")).toBeTruthy());

		fireEvent.click(screen.getByTestId("v2-kn-bind-pick"));
		await waitFor(() => expect(screen.getByTestId("v2-kn-skeleton-preview")).toBeTruthy());
		expect(pi.knowledgeAct).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "initSkeleton",
				input: { vaultRoot: "/tmp/demo-vault", dryRun: true },
			}),
		);
		expect(screen.getByText("Wiki/Index.md")).toBeTruthy();

		// Switching profile or expanding skeleton must not re-run initial config fetch and clobber picked vault
		const configCallsBefore = pi.getKnowledgeVaultConfig.mock.calls.length;
		fireEvent.click(screen.getByRole("button", { name: "课题工作库" }));
		await waitFor(() =>
			expect(screen.getByRole("button", { name: "课题工作库" }).getAttribute("aria-pressed")).toBe("true"),
		);
		expect(pi.getKnowledgeVaultConfig).toHaveBeenCalledTimes(configCallsBefore);
		expect(screen.getByText("/tmp/demo-vault")).toBeTruthy();
	});
});

function installTidyPi() {
	return installBasePi({
		knowledgeRead: vi.fn(async ({ query }: { query: string }) => {
			if (query === "overview") {
				return {
					state: "bound",
					binding: { vaultId: "v1", revision: 7, label: "LabVault" },
					project: null,
					index: { coverage: "ready", noteCount: 4 },
					recentNotes: [],
				};
			}
			if (query === "tidyPlans") return [];
			if (query === "tidyFiles") {
				return {
					id: "plan-1",
					total: 1,
					offset: 0,
					limit: 50,
					items: [{ path: "Notes/experiment.md", categories: ["frontmatter"], diff: SAMPLE_DIFF }],
				};
			}
			if (query === "tidyHistory") {
				return [
					{
						id: "batch-99",
						createdAt: 1700000000000,
						items: [{ path: "Notes/experiment.md", status: "applied" }],
					},
				];
			}
			if (query === "reviewHistory") return { items: [] };
			return {};
		}),
		knowledgeAct: vi.fn(async ({ action }: { action: string }) => {
			if (action === "createTidyPlan") return { id: "plan-1", files: 1, staged: true };
			if (action === "tidyApply")
				return { batchId: "batch-99", items: [{ path: "Notes/experiment.md", status: "applied" }] };
			if (action === "tidyUndo") return { reverted: true };
			return {};
		}),
	});
}

describe("Knowledge Tidy Diff & Skills Connector UI (T818)", () => {
	beforeEach(() => {
		useI18nStore.setState({ language: "zh" });
		useSessionsStore.setState({ cwd: "/work/demo" } as never);
	});
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("renders unified diff preview, applies selected fixes, and supports one-click undo", async () => {
		const pi = installTidyPi();
		const onMutated = vi.fn();
		render(<VaultTidyReviewModal onClose={vi.fn()} onMutated={onMutated} onOpenBind={vi.fn()} />);

		await waitFor(() =>
			expect((screen.getByTestId("v2-kn-plan-btn") as HTMLButtonElement).disabled).toBe(false),
		);
		fireEvent.click(screen.getByTestId("v2-kn-plan-btn"));
		await waitFor(() => expect(screen.getByTestId("v2-kn-diff-preview")).toBeTruthy());
		expect(screen.getByText("+title: Experiment A")).toBeTruthy();
		expect(screen.getByText("-# experiment")).toBeTruthy();

		fireEvent.click(screen.getByTestId("v2-kn-tidy-apply-btn"));
		await waitFor(() =>
			expect(pi.knowledgeAct).toHaveBeenCalledWith(
				expect.objectContaining({
					action: "tidyApply",
					input: { revision: 7, planId: "plan-1", exclude: [] },
				}),
			),
		);
		expect(onMutated).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByRole("button", { name: /变更历史/ }));
		await waitFor(() => expect(screen.getByTestId("v2-kn-undo-batch-99")).toBeTruthy());
		fireEvent.click(screen.getByTestId("v2-kn-undo-batch-99"));
		await waitFor(() =>
			expect(pi.knowledgeAct).toHaveBeenCalledWith(
				expect.objectContaining({ action: "tidyUndo", input: { revision: 7, batchId: "batch-99" } }),
			),
		);
	});
});

describe("Knowledge Tidy Plan Regression (T818)", () => {
	beforeEach(() => {
		useI18nStore.setState({ language: "zh" });
		useSessionsStore.setState({ cwd: "/work/demo" } as never);
	});
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("keeps excluded file state and avoids reload loops when an initial tidy plan already exists", async () => {
		const knowledgeRead = vi.fn(async ({ query }: { query: string }) => {
			if (query === "overview") {
				return {
					state: "bound",
					binding: { vaultId: "v1", revision: 7, label: "LabVault" },
					project: null,
					index: { coverage: "ready", noteCount: 4 },
					recentNotes: [],
				};
			}
			if (query === "tidyPlans") return [{ id: "plan-existing", files: 2, staged: true }];
			if (query === "tidyFiles") {
				return {
					id: "plan-existing",
					total: 2,
					offset: 0,
					limit: 50,
					items: [
						{ path: "Notes/a.md", categories: ["frontmatter"], diff: SAMPLE_DIFF },
						{ path: "Notes/b.md", categories: ["links"], diff: SAMPLE_DIFF },
					],
				};
			}
			return {};
		});
		installBasePi({ knowledgeRead });

		render(<VaultTidyReviewModal onClose={vi.fn()} onMutated={vi.fn()} onOpenBind={vi.fn()} />);
		await waitFor(() => expect(screen.getByRole("checkbox", { name: "Notes/a.md" })).toBeTruthy());

		const readsBeforeToggle = knowledgeRead.mock.calls.filter(([r]) => r.query === "tidyPlans").length;
		const checkbox = screen.getByRole("checkbox", { name: "Notes/a.md" }) as HTMLInputElement;
		fireEvent.click(checkbox);
		expect(checkbox.checked).toBe(false);
		expect(screen.getByTestId("v2-kn-tidy-apply-btn").textContent).toContain("1");
		expect(knowledgeRead.mock.calls.filter(([r]) => r.query === "tidyPlans").length).toBe(readsBeforeToggle);
	});
});

describe("SkillsView Knowledge Connector (T818)", () => {
	beforeEach(() => {
		useI18nStore.setState({ language: "zh" });
		useSessionsStore.setState({ cwd: "/work/demo" } as never);
	});
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("opens KnowledgeVaultPanel in SkillsView instead of looping back to SettingsSheet", async () => {
		const openWithSpy = vi.spyOn(useSettingsStore.getState(), "openWith");
		vi.spyOn(useSettingsStore.getState(), "refresh").mockResolvedValue(undefined);
		const { SkillsView } = await import("../skills/SkillsView");
		installBasePi({
			listSkillRepositories: vi.fn(async () => []),
			getMcpConfig: vi.fn(async () => ({ servers: [] })),
			getMcpStatus: vi.fn(async () => ({ servers: [] })),
			getZoteroStatus: vi.fn(async () => ({ localApiReachable: false })),
			getInstitutionalStatus: vi.fn(async () => ({ config: { configured: false } })),
			listPluginSources: vi.fn(async () => []),
			onMcpEvent: vi.fn(() => () => undefined),
			getExtensionCredentialStatus: vi.fn(async () => ({ keychain: true, zotero: false, webdavOrigins: [] })),
			getResearchSkillStatus: vi.fn(async () => ({
				installed: false,
				checking: false,
				updating: false,
				packs: [],
			})),
			listConfiguredPackages: vi.fn(async () => []),
		});
		useUiStore.setState({ capabilityDrawer: "knowledge" } as never);
		render(<SkillsView />);

		await waitFor(() => {
			expect(screen.getByTestId("v2-knowledge-vault-panel")).toBeTruthy();
		});
		expect(openWithSpy).not.toHaveBeenCalled();
	});
});
