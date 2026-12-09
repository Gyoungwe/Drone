// @vitest-environment jsdom
import type { SessionMeta } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useContextMenuStore } from "../../components/ui/ContextMenu";
import { useI18nStore } from "../../i18n";
import { useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { useToastsStore } from "../../stores/toasts";
import { useConfirmStore } from "../confirm-store";
import { DEFAULT_SIDEBAR_PREFS, useSidebarPrefs } from "../sidebar-prefs";
import { SESSION_DRAG_TYPE, SidebarProjects } from "./SidebarProjects";

const session = (id: string, cwd: string, name: string, at: number): SessionMeta => ({
	sessionId: id,
	sessionFile: `/s/${id}.jsonl`,
	cwd,
	name,
	active: false,
	messageCount: 2,
	createdAt: at,
});

const pi = {
	ensureProjectTrust: vi.fn(async () => true),
	moveSessionToProject: vi.fn(async () => ({ sessionFile: "/s/moved.jsonl" })),
	fileAction: vi.fn(async () => null),
	getProjectTrust: vi.fn(async () => ({ trusted: true, decision: true, protectedResources: true })),
};

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	vi.stubGlobal("pi", pi);
	useSidebarPrefs.setState(DEFAULT_SIDEBAR_PREFS);
	useToastsStore.setState({ toasts: [] });
	useSessionsStore.setState({ activeSessionId: null, cwd: null, sessions: [] });
	useProjectsStore.setState({
		loaded: true,
		addedProjects: [],
		load: vi.fn(async () => undefined),
		allSessions: [session("s-a", "/work/alpha", "比较 scVI", 2), session("s-b", "/work/beta", "读文献", 1)],
	});
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	useContextMenuStore.setState({ menu: null, prompt: null });
	useConfirmStore.getState().settle(false);
});

const menuIds = () =>
	useContextMenuStore
		.getState()
		.menu?.groups.flat()
		.map((i) => i.id) ?? [];
const projectRow = (name: string) => screen.getByRole("button", { name: new RegExp(name) });

describe("V2 sidebar projects", () => {
	it("opens the sort menu with the current order checked and switches order", () => {
		render(<SidebarProjects />);
		fireEvent.click(screen.getByRole("button", { name: "排列方式" }));
		const items = useContextMenuStore.getState().menu?.groups.flat() ?? [];
		expect(items.map((i) => [i.id, Boolean(i.checked)])).toEqual([
			["sort:recent", true],
			["sort:name", false],
			["sort:count", false],
		]);
		act(() => items[1]?.onSelect());
		expect(useSidebarPrefs.getState().sort).toBe("name");
	});

	it("the + button adds a project through the folder picker", () => {
		const addProject = vi.fn(async () => undefined);
		useProjectsStore.setState({ addProject });
		render(<SidebarProjects />);
		fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
		expect(addProject).toHaveBeenCalledOnce();
	});

	it("a project the roster refuses shows a failure toast instead of failing silently", async () => {
		useProjectsStore.setState({
			addProject: vi.fn(async () => Promise.reject(new Error("日常空间不是项目，不能添加"))),
		});
		render(<SidebarProjects />);
		fireEvent.click(screen.getByRole("button", { name: "新建项目" }));
		await waitFor(() =>
			expect(useToastsStore.getState().toasts).toMatchObject([
				{ severity: "error", titleKey: "contextMenu.failed", detail: "日常空间不是项目，不能添加" },
			]),
		);
	});

	it("right-clicking a project opens its menu; delete asks first", async () => {
		const deleteProject = vi.fn(async () => undefined);
		useProjectsStore.setState({ deleteProject });
		render(<SidebarProjects />);
		fireEvent.contextMenu(projectRow("alpha"));
		await waitFor(() =>
			expect(menuIds()).toEqual([
				"newTask",
				"openSpace",
				"reveal",
				"rename",
				"migrate",
				"hide",
				"trust",
				"delete",
			]),
		);

		act(() => useContextMenuStore.getState().menu?.groups[2]?.[0]?.onSelect());
		expect(useConfirmStore.getState().pending?.danger).toBe(true);
		act(() => useConfirmStore.getState().settle(true));
		await waitFor(() => expect(deleteProject).toHaveBeenCalledWith("/work/alpha"));
	});

	it("rename sets a sidebar display name without touching the folder", async () => {
		render(<SidebarProjects />);
		fireEvent.contextMenu(projectRow("alpha"));
		await waitFor(() => expect(useContextMenuStore.getState().menu).not.toBeNull());
		act(() => useContextMenuStore.getState().menu?.groups[1]?.[0]?.onSelect());
		act(() => useContextMenuStore.getState().prompt?.onSubmit("单细胞图谱"));
		expect(useSidebarPrefs.getState().aliases).toEqual({ "/work/alpha": "单细胞图谱" });
		expect(screen.getByRole("button", { name: /单细胞图谱/ })).toBeTruthy();
	});
});

describe("V2 sidebar: immediate project context menu", () => {
	it("right-clicking project row or its label span opens the menu immediately even while trust query is pending", async () => {
		let finishTrust!: (v: { trusted: boolean; decision: boolean; protectedResources: boolean }) => void;
		pi.getProjectTrust.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finishTrust = resolve;
				}),
		);
		render(<SidebarProjects />);
		const labelSpan = projectRow("alpha").querySelector(".v2-side-project-name") as HTMLElement;
		fireEvent.contextMenu(labelSpan, { clientX: 48, clientY: 96 });
		expect(useContextMenuStore.getState().menu).not.toBeNull();
		expect(menuIds()).toContain("newTask");
		expect(menuIds()).toContain("openSpace");
		finishTrust({ trusted: true, decision: true, protectedResources: true });
		await waitFor(() => expect(menuIds()).toContain("trust"));
	});
});

describe("V2 sidebar: moving sessions", () => {
	it("dragging a session onto another project moves it there", async () => {
		render(<SidebarProjects />);
		const data = new Map<string, string>();
		const dataTransfer = {
			setData: (k: string, v: string) => data.set(k, v),
			getData: (k: string) => data.get(k) ?? "",
			get types() {
				return [...data.keys()];
			},
			effectAllowed: "",
			dropEffect: "",
		};
		fireEvent.dragStart(screen.getByRole("button", { name: "比较 scVI" }), { dataTransfer });
		const beta = projectRow("beta").closest("[data-testid=v2-side-project]") as HTMLElement;
		fireEvent.dragOver(beta, { dataTransfer });
		fireEvent.drop(beta, { dataTransfer });

		await waitFor(() =>
			expect(pi.moveSessionToProject).toHaveBeenCalledWith("s-a", "/s/s-a.jsonl", "/work/beta"),
		);
		expect(pi.ensureProjectTrust).toHaveBeenCalledWith("/work/beta");
	});

	it("the session menu's 移动到项目… opens a second menu listing the other projects", async () => {
		render(<SidebarProjects />);
		const alpha = projectRow("alpha").closest("[data-testid=v2-side-project]") as HTMLElement;
		fireEvent.contextMenu(within(alpha).getByRole("button", { name: "比较 scVI" }));
		expect(menuIds()).toEqual(["open", "rename", "move", "archive", "delete"]);

		act(() => useContextMenuStore.getState().menu?.groups[1]?.[0]?.onSelect());
		expect(menuIds()).toEqual(["move:/work/beta"]);
		act(() => useContextMenuStore.getState().menu?.groups[0]?.[0]?.onSelect());
		await waitFor(() =>
			expect(pi.moveSessionToProject).toHaveBeenCalledWith("s-a", "/s/s-a.jsonl", "/work/beta"),
		);
	});

	it("a dragged session dropped on its own project does nothing", () => {
		render(<SidebarProjects />);
		const data = new Map([[SESSION_DRAG_TYPE, "s-a"]]);
		const dataTransfer = { getData: (k: string) => data.get(k) ?? "", types: [SESSION_DRAG_TYPE] };
		const alpha = projectRow("alpha").closest("[data-testid=v2-side-project]") as HTMLElement;
		fireEvent.drop(alpha, { dataTransfer });
		expect(pi.moveSessionToProject).not.toHaveBeenCalled();
	});
});
