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
