import { afterEach, describe, expect, it, vi } from "vitest";

const piMock = vi.hoisted(() => ({
	ensureProjectTrust: vi.fn(async () => false),
	moveSessionToProject: vi.fn(async () => ({ sessionFile: "/sessions/moved.jsonl" })),
	getProjectTrust: vi.fn(async () => ({ trusted: false, decision: false, protectedResources: true })),
	reviewProjectTrust: vi.fn(async () => ({ trusted: true, decision: true, protectedResources: true })),
}));

vi.mock("../api", () => ({
	getPi: () => piMock,
}));

import { useContextMenuStore } from "../components/ui/ContextMenu";
import { useProjectsStore } from "../stores/projects";
import { useUiStore } from "../stores/ui";
import { buildProjectMenu, moveSessionTo, openProjectMenu } from "./project-actions";

const t = ((key: string) => key) as Parameters<typeof buildProjectMenu>[1];
const group = { cwd: "/work/p", label: "P", daily: false } as Parameters<typeof buildProjectMenu>[0];
const trustItem = (menu: ReturnType<typeof buildProjectMenu>) =>
	menu.flat().find((item) => item.id === "trust");

afterEach(() => {
	vi.clearAllMocks();
});

describe("moveSessionTo trust boundary", () => {
	it("aborts move when ensureProjectTrust returns false (user declined trust)", async () => {
		piMock.ensureProjectTrust.mockResolvedValueOnce(false);
		await moveSessionTo(
			{
				sessionId: "s-1",
				sessionFile: "/sessions/s-1.jsonl",
				cwd: "/work/a",
				active: true,
				createdAt: 1,
				messageCount: 1,
			},
			{ cwd: "/work/untrusted", label: "Untrusted" },
		);
		expect(piMock.ensureProjectTrust).toHaveBeenCalledWith("/work/untrusted");
		expect(piMock.moveSessionToProject).not.toHaveBeenCalled();
	});
});

describe("项目右键菜单：信任 / 取消信任", () => {
	it("打开菜单只做只读查询（不弹窗），未信任时显示「信任这个项目…」", async () => {
		await openProjectMenu(1, 2, group, t);
		expect(piMock.getProjectTrust).toHaveBeenCalledWith("/work/p");
		expect(piMock.reviewProjectTrust).not.toHaveBeenCalled();
		const menu = useContextMenuStore.getState().menu?.groups ?? [];
		expect(trustItem(menu)?.label).toBe("workbench.v2Sidebar.trustProject");
	});

	it("复审：信任现状没读到（查询失败）时不给信任项，不把「未知」显示成「取消信任」", async () => {
		piMock.getProjectTrust.mockRejectedValueOnce(new Error("offline"));
		await openProjectMenu(1, 2, group, t);
		const menu = useContextMenuStore.getState().menu?.groups ?? [];
		expect(menu.flat().some((item) => item.id === "hide")).toBe(true);
		expect(trustItem(menu)).toBeUndefined();
		expect(piMock.reviewProjectTrust).not.toHaveBeenCalled();
	});

	it("改回信任 / 取消信任都只走信任确认（reviewProjectTrust），菜单本身不改信任", async () => {
		const trusted = { trusted: true, decision: true, protectedResources: true };
		const item = trustItem(buildProjectMenu(group, t, trusted));
		expect(item?.label).toBe("workbench.v2Sidebar.untrustProject");
		item?.onSelect();
		await vi.waitFor(() => expect(piMock.reviewProjectTrust).toHaveBeenCalledWith("/work/p"));
	});

	it("右键项目行时先同步弹出菜单（不等待 IPC），信任查回后再就地更新；若已关闭则不重新弹出", async () => {
		useContextMenuStore.getState().close();
		let resolveTrust!: (state: { trusted: boolean; decision: boolean; protectedResources: boolean }) => void;
		piMock.getProjectTrust.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveTrust = resolve;
				}),
		);
		const pending = openProjectMenu(10, 20, group, t);
		// 同步立即已弹出菜单，无需等待 getProjectTrust
		expect(useContextMenuStore.getState().menu).not.toBeNull();
		expect(useContextMenuStore.getState().menu?.x).toBe(10);
		expect(useContextMenuStore.getState().menu?.y).toBe(20);
		resolveTrust({ trusted: true, decision: true, protectedResources: true });
		await pending;
		expect(trustItem(useContextMenuStore.getState().menu?.groups ?? [])?.label).toBe(
			"workbench.v2Sidebar.untrustProject",
		);

		// 若用户在异步刷新完成前关闭了菜单，刷新回来不得把菜单重新弹出来
		let resolveClosed!: (state: { trusted: boolean; decision: boolean; protectedResources: boolean }) => void;
		piMock.getProjectTrust.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveClosed = resolve;
				}),
		);
		const pendingClosed = openProjectMenu(30, 40, group, t);
		expect(useContextMenuStore.getState().menu).not.toBeNull();
		useContextMenuStore.getState().close();
		resolveClosed({ trusted: false, decision: false, protectedResources: true });
		await pendingClosed;
		expect(useContextMenuStore.getState().menu).toBeNull();
	});
});

describe("项目右键菜单竞态边界", () => {
	const groupA = { cwd: "/work/a", label: "A", daily: false } as Parameters<typeof buildProjectMenu>[0];
	const groupB = { cwd: "/work/b", label: "B", daily: false } as Parameters<typeof buildProjectMenu>[0];

	it("快速连续右键 Project A → Project B 时，A 的迟到 refresh 不得覆写 B 菜单", async () => {
		let resolveA!: (state: { trusted: boolean; decision: boolean; protectedResources: boolean }) => void;
		let resolveB!: (state: { trusted: boolean; decision: boolean; protectedResources: boolean }) => void;
		piMock.getProjectTrust
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveA = resolve;
					}),
			)
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveB = resolve;
					}),
			);

		const pendingA = openProjectMenu(10, 20, groupA, t);
		const pendingB = openProjectMenu(50, 60, groupB, t);
		resolveA({ trusted: true, decision: true, protectedResources: true });
		await pendingA;
		expect(useContextMenuStore.getState().menu?.x).toBe(50);
		expect(useContextMenuStore.getState().menu?.y).toBe(60);

		resolveB({ trusted: false, decision: false, protectedResources: true });
		await pendingB;
		expect(useContextMenuStore.getState().menu?.x).toBe(50);
		expect(trustItem(useContextMenuStore.getState().menu?.groups ?? [])?.label).toBe(
			"workbench.v2Sidebar.trustProject",
		);
	});

	it("切到会话菜单后 A 的在途 refresh 不得覆写，且缓存与刷新一致时不无谓重开菜单", async () => {
		let resolveLate!: (state: { trusted: boolean; decision: boolean; protectedResources: boolean }) => void;
		piMock.getProjectTrust.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveLate = resolve;
				}),
		);
		const pendingLate = openProjectMenu(70, 80, groupA, t);
		useContextMenuStore
			.getState()
			.open(90, 100, [[{ id: "session-delete", label: "Delete", onSelect: vi.fn() }]]);
		const sessionMenu = useContextMenuStore.getState().menu;
		resolveLate({ trusted: false, decision: false, protectedResources: true });
		await pendingLate;
		expect(useContextMenuStore.getState().menu).toBe(sessionMenu);

		piMock.getProjectTrust.mockResolvedValueOnce({
			trusted: false,
			decision: false,
			protectedResources: true,
		});
		const pendingSame = openProjectMenu(11, 22, groupB, t);
		const initialMenu = useContextMenuStore.getState().menu;
		await pendingSame;
		expect(useContextMenuStore.getState().menu).toBe(initialMenu);
	});
});

describe("项目右键「打开项目空间」", () => {
	it("先选中该项目，再切到项目空间页；日常空间也有这一项", () => {
		useUiStore.getState().setView("chat");
		const item = buildProjectMenu(group, t)
			.flat()
			.find((i) => i.id === "openSpace");
		expect(item?.label).toBe("workbench.v2Sidebar.openProjectSpace");
		item?.onSelect();
		expect(useProjectsStore.getState().selectedCwd).toBe("/work/p");
		expect(useUiStore.getState().view).toBe("projects");
		const daily = buildProjectMenu({ ...group, daily: true }, t).flat();
		expect(daily.map((i) => i.id)).toEqual(["newTask", "openSpace", "reveal"]);
	});
});
