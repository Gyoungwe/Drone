// @vitest-environment jsdom
import type { ProjectMeta, ProjectMetaPatch } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SidebarProjectGroupData } from "../../components/workbench/SidebarSessions";
import { useI18nStore } from "../../i18n";
import { COMPOSER_FOCUS_EVENT, NEW_SESSION_DRAFT_KEY, useDraftStore } from "../../stores/drafts";
import { useSessionsStore } from "../../stores/sessions";
import { useToastsStore } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { ProjectGoalsSection } from "./ProjectGoalsSection";
import { useProjectSpaceStore } from "./use-project-meta";

const CWD = "/work/fibrosis-study";

const makeGroup = (daily = false): SidebarProjectGroupData => ({
	cwd: daily ? "/home/.drone/daily" : CWD,
	label: daily ? "日常" : "纤维化课题",
	daily,
	count: 0,
	sessions: [],
});

const testState = {
	storedMeta: {} as ProjectMeta,
	setProjectMetaMock: vi.fn(),
};

function setupProjectGoalsEnv() {
	useI18nStore.setState({ language: "zh" });
	useUiStore.setState({ view: "projects" });
	useToastsStore.setState({ toasts: [] });
	useDraftStore.setState({ bySession: {} });
	useSessionsStore.setState({ sessions: [], activeSessionId: null, cwd: "" });
	testState.storedMeta = {
		goal: "完成单细胞图谱初稿",
		items: [
			{
				id: "item-a",
				title: "跑通 Harmony 去批次",
				status: "todo",
				doneMeans: "UMAP 批次混合均匀",
				updatedAt: 1000,
			},
			{ id: "item-b", title: "整理样本质控表", status: "done", updatedAt: 900 },
		],
	};
	testState.setProjectMetaMock = vi.fn(
		async (_cwd: string, patch: ProjectMetaPatch): Promise<ProjectMeta> => {
			const next: ProjectMeta = { ...testState.storedMeta };
			if (patch.goal !== undefined) {
				if (patch.goal.trim()) next.goal = patch.goal.trim();
				else delete next.goal;
			}
			if (patch.items !== undefined) {
				if (patch.items.length) next.items = patch.items;
				else delete next.items;
			}
			testState.storedMeta = next;
			return next;
		},
	);
	vi.stubGlobal("pi", {
		getProjectMeta: vi.fn(async () => testState.storedMeta),
		setProjectMeta: testState.setProjectMetaMock,
		ensureProjectTrust: vi.fn(async () => true),
	});
	useProjectSpaceStore.setState({
		meta: { [CWD]: testState.storedMeta },
		pending: {},
		archived: {},
		migration: "done",
	});
}

beforeEach(setupProjectGoalsEnv);
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("ProjectGoalsSection goal & visibility", () => {
	it("does not render for daily workspace", () => {
		const { container } = render(<ProjectGoalsSection group={makeGroup(true)} />);
		expect(container.firstChild).toBeNull();
	});

	it("edits and saves project goal on blur and Cmd+Enter", async () => {
		render(<ProjectGoalsSection group={makeGroup()} />);

		fireEvent.click(screen.getByTestId("v2-proj-goal-display"));
		const textarea = screen.getByTestId("v2-proj-goal-input");
		fireEvent.change(textarea, { target: { value: "完成主图 1-3 与差异通路验证" } });
		fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });

		await waitFor(() => {
			expect(testState.setProjectMetaMock).toHaveBeenCalledWith(CWD, {
				goal: "完成主图 1-3 与差异通路验证",
			});
		});
		expect(screen.getByTestId("v2-proj-goal-display").textContent).toBe("完成主图 1-3 与差异通路验证");
	});
});

describe("ProjectGoalsSection items workflow", () => {
	it("adds item on submit, cycles status, and filters by status", async () => {
		render(<ProjectGoalsSection group={makeGroup()} />);

		expect(screen.getByTestId("v2-proj-items-open-count").textContent).toBe("1");

		const addInput = screen.getByTestId("v2-proj-item-add-input");
		fireEvent.change(addInput, { target: { value: "绘制通路富集气泡图" } });
		const form = addInput.closest("form");
		expect(form).not.toBeNull();
		if (form) fireEvent.submit(form);

		await waitFor(() => {
			expect(screen.getByText("绘制通路富集气泡图")).toBeTruthy();
		});
		expect(screen.getByTestId("v2-proj-items-open-count").textContent).toBe("2");

		const rowA = within(screen.getByTestId("v2-proj-item-item-a"));
		fireEvent.click(rowA.getByRole("button", { name: /切换事项状态（当前：待办）/ }));
		await waitFor(() => {
			expect(testState.storedMeta.items?.find((i) => i.id === "item-a")?.status).toBe("in_progress");
		});

		fireEvent.click(screen.getByRole("radio", { name: /进行中/ }));
		expect(screen.getByText("跑通 Harmony 去批次")).toBeTruthy();
		expect(screen.queryByText("整理样本质控表")).toBeNull();
	});

	it("edits item details, starts session with prefilled draft, and deletes item", async () => {
		const focusListener = vi.fn();
		window.addEventListener(COMPOSER_FOCUS_EVENT, focusListener);

		render(<ProjectGoalsSection group={makeGroup()} />);
		const rowA = within(screen.getByTestId("v2-proj-item-item-a"));

		fireEvent.click(rowA.getByRole("button", { name: "编辑" }));
		fireEvent.change(screen.getByLabelText("完成标准"), { target: { value: "输出 300dpi UMAP 图" } });
		fireEvent.change(screen.getByLabelText("备注"), { target: { value: "优先用患者 A/B 队列" } });
		fireEvent.click(screen.getByRole("button", { name: "保存" }));

		await waitFor(() => {
			expect(screen.getByText(/输出 300dpi UMAP 图/)).toBeTruthy();
			expect(screen.getByText("优先用患者 A/B 队列")).toBeTruthy();
		});

		const updatedRowA = within(screen.getByTestId("v2-proj-item-item-a"));
		fireEvent.click(updatedRowA.getByRole("button", { name: "发起会话" }));
		expect(useUiStore.getState().view).toBe("chat");
		const sessionState = useSessionsStore.getState();
		expect(sessionState.cwd).toBe(CWD);
		const draftKey = sessionState.activeSessionId ?? NEW_SESSION_DRAFT_KEY;
		expect(useDraftStore.getState().bySession[draftKey]?.text).toBe(
			"跑通 Harmony 去批次\n完成标准：输出 300dpi UMAP 图",
		);
		expect(focusListener).toHaveBeenCalledTimes(1);

		fireEvent.click(updatedRowA.getByRole("button", { name: "删除" }));
		await waitFor(() => {
			expect(testState.storedMeta.items?.some((i) => i.id === "item-a")).toBe(false);
		});

		window.removeEventListener(COMPOSER_FOCUS_EVENT, focusListener);
	});

	it("does not emit itemDeleted toast when delete persistence fails", async () => {
		testState.setProjectMetaMock.mockRejectedValueOnce(new Error("项目未信任"));
		render(<ProjectGoalsSection group={makeGroup()} />);
		const rowA = within(screen.getByTestId("v2-proj-item-item-a"));
		fireEvent.click(rowA.getByRole("button", { name: "删除" }));
		await waitFor(() => {
			expect(useToastsStore.getState().toasts.some((toast) => toast.severity === "error")).toBe(true);
		});
		expect(
			useToastsStore.getState().toasts.some((toast) => toast.titleKey === "workbench.v2Projects.itemDeleted"),
		).toBe(false);
	});
});
