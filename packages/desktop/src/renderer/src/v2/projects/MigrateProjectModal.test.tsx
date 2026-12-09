// @vitest-environment jsdom
import type { ProjectMigrationPreview, ProjectMigrationResult } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useToastsStore } from "../../stores/toasts";
import { useSidebarPrefs } from "../sidebar-prefs";
import { MigrateProjectModal } from "./MigrateProjectModal";
import { setProjectArchived, useProjectSpaceStore } from "./use-project-meta";

function makePreview(overrides: Partial<ProjectMigrationPreview> = {}): ProjectMigrationPreview {
	return {
		sourceRoot: "/work/old-study",
		targetRoot: "/work/new-study",
		canMigrate: true,
		blockingReasons: [],
		targetTrusted: true,
		sessionCount: 2,
		busySessionCount: 0,
		hasProjectMeta: true,
		targetHasProjectMeta: false,
		hasAgentsFile: true,
		targetHasAgentsFile: false,
		memoryFileCount: 3,
		observationCount: 5,
		hasWorkspacePrefs: true,
		movableEntryCount: 4,
		fileCollisionNames: [],
		fileCollisionCount: 0,
		...overrides,
	};
}

function makeResult(overrides: Partial<ProjectMigrationResult> = {}): ProjectMigrationResult {
	return {
		sourceRoot: "/work/old-study",
		targetRoot: "/work/new-study",
		migratedSessions: 2,
		failedSessions: [],
		migratedMeta: true,
		skippedMetaConflict: false,
		migratedAgents: true,
		skippedAgentsConflict: false,
		migratedMemoryFiles: 3,
		migratedObservations: 5,
		migratedWorkspacePrefs: true,
		movedEntries: 0,
		removedSourceFromRoster: true,
		...overrides,
	};
}

const pi = {
	pickDirectory: vi.fn<() => Promise<string | null>>(),
	previewProjectMigration: vi.fn<(s: string, t: string) => Promise<ProjectMigrationPreview>>(),
	migrateProjectDirectory:
		vi.fn<
			(input: {
				sourceCwd: string;
				targetCwd: string;
				moveFiles?: boolean;
			}) => Promise<ProjectMigrationResult>
		>(),
	ensureProjectTrust: vi.fn<(cwd: string) => Promise<boolean>>(),
	listAllSessions: vi.fn(async () => []),
	listProjects: vi.fn(async () => ({ projects: ["/work/new-study"], legacyImported: true })),
	getDailyDir: vi.fn(async () => "/home/.drone/daily"),
};

beforeEach(() => {
	localStorage.clear();
	vi.clearAllMocks();
	(window as unknown as { pi: typeof pi }).pi = pi;
	useI18nStore.setState({ language: "zh" });
	useToastsStore.setState({ toasts: [] });
	useSidebarPrefs.setState({ sort: "recent", aliases: { "/work/old-study": "旧课题别名" }, hidden: {} });
	useProjectSpaceStore.setState({
		meta: { "/work/old-study": { goal: "旧目标" } },
		pending: {},
		archived: {},
	});
	setProjectArchived("/work/old-study", true);
	useProjectsStore.setState({
		allSessions: [],
		addedProjects: ["/work/old-study"],
		selectedCwd: "/work/old-study",
	});
	useSessionsStore.setState({ sessions: [], activeSessionId: null });
	// jsdom 没有原生 HTMLDialogElement.showModal
	if (!HTMLDialogElement.prototype.showModal) {
		HTMLDialogElement.prototype.showModal = function showModal() {
			this.setAttribute("open", "");
		};
	}
	if (!HTMLDialogElement.prototype.close) {
		HTMLDialogElement.prototype.close = function close() {
			this.removeAttribute("open");
		};
	}
});

afterEach(() => {
	cleanup();
});

it("disables confirm when preview is blocked and displays blocking reasons", async () => {
	pi.pickDirectory.mockResolvedValue("/work/old-study/nested");
	pi.previewProjectMigration.mockResolvedValue(
		makePreview({
			canMigrate: false,
			blockingReasons: ["源目录与目标目录存在父子嵌套关系，不可迁移"],
		}),
	);
	const onClose = vi.fn();
	render(<MigrateProjectModal sourceCwd="/work/old-study" onClose={onClose} />);

	fireEvent.click(screen.getByTestId("v2-proj-migrate-pick"));
	await waitFor(() => expect(screen.getByTestId("v2-proj-migrate-blocked")).toBeTruthy());

	expect(screen.getByTestId("v2-proj-migrate-blocked").textContent).toContain("父子嵌套");
	const confirmBtn = screen.getByRole("button", { name: "开始迁移" }) as HTMLButtonElement;
	expect(confirmBtn.disabled).toBe(true);
	expect(pi.migrateProjectDirectory).not.toHaveBeenCalled();
});

it("prompts ensureProjectTrust before migrating an untrusted target and aborts if declined", async () => {
	pi.pickDirectory.mockResolvedValue("/work/new-study");
	pi.previewProjectMigration.mockResolvedValue(makePreview({ targetTrusted: false }));
	pi.ensureProjectTrust.mockResolvedValue(false);
	const onClose = vi.fn();
	render(<MigrateProjectModal sourceCwd="/work/old-study" onClose={onClose} />);

	fireEvent.click(screen.getByTestId("v2-proj-migrate-pick"));
	await waitFor(() => expect(screen.getByTestId("v2-proj-migrate-untrusted")).toBeTruthy());

	fireEvent.click(screen.getByRole("button", { name: "开始迁移" }));
	await waitFor(() => expect(pi.ensureProjectTrust).toHaveBeenCalledWith("/work/new-study"));

	expect(pi.migrateProjectDirectory).not.toHaveBeenCalled();
	expect(onClose).not.toHaveBeenCalled();
});

it("keeps moveFiles unchecked by default and blocks confirm when checked with collisions", async () => {
	pi.pickDirectory.mockResolvedValue("/work/new-study");
	pi.previewProjectMigration.mockResolvedValue(
		makePreview({
			fileCollisionCount: 1,
			fileCollisionNames: ["README.md"],
		}),
	);
	render(<MigrateProjectModal sourceCwd="/work/old-study" onClose={vi.fn()} />);

	fireEvent.click(screen.getByTestId("v2-proj-migrate-pick"));
	await waitFor(() => expect(screen.getByTestId("v2-proj-migrate-summary")).toBeTruthy());

	const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
	expect(checkbox.checked).toBe(false);
	const confirmBtn = screen.getByRole("button", { name: "开始迁移" }) as HTMLButtonElement;
	expect(confirmBtn.disabled).toBe(false);

	fireEvent.click(checkbox);
	expect(checkbox.checked).toBe(true);
	expect(screen.getByTestId("v2-proj-migrate-collisions")).toBeTruthy();
	expect(confirmBtn.disabled).toBe(true);

	fireEvent.click(checkbox);
	expect(confirmBtn.disabled).toBe(false);
});

it("trusts target, migrates prefs, refreshes roster, and selects targetRoot on success", async () => {
	pi.pickDirectory.mockResolvedValue("/work/new-study");
	pi.previewProjectMigration.mockResolvedValue(makePreview({ targetTrusted: false }));
	pi.ensureProjectTrust.mockResolvedValue(true);
	pi.migrateProjectDirectory.mockResolvedValue(makeResult());
	const onClose = vi.fn();
	render(<MigrateProjectModal sourceCwd="/work/old-study" onClose={onClose} />);

	fireEvent.click(screen.getByTestId("v2-proj-migrate-pick"));
	await waitFor(() => expect(screen.getByTestId("v2-proj-migrate-summary")).toBeTruthy());

	fireEvent.click(screen.getByRole("button", { name: "开始迁移" }));
	await waitFor(() => expect(pi.migrateProjectDirectory).toHaveBeenCalledOnce());
	expect(pi.ensureProjectTrust).toHaveBeenCalledWith("/work/new-study");
	expect(pi.migrateProjectDirectory).toHaveBeenCalledWith({
		sourceCwd: "/work/old-study",
		targetCwd: "/work/new-study",
		moveFiles: false,
	});
	await waitFor(() => expect(onClose).toHaveBeenCalledOnce());

	expect(useSidebarPrefs.getState().aliases["/work/new-study"]).toBe("旧课题别名");
	expect(useSidebarPrefs.getState().aliases["/work/old-study"]).toBeUndefined();
	expect("/work/new-study" in useProjectSpaceStore.getState().archived).toBe(true);
	expect("/work/old-study" in useProjectSpaceStore.getState().archived).toBe(false);
	expect(useProjectsStore.getState().selectedCwd).toBe("/work/new-study");
});
