// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pi = vi.hoisted(() => ({
	listAllSessions: vi.fn(),
	getDailyDir: vi.fn(),
	listProjects: vi.fn(),
	importLegacyProjects: vi.fn(),
	addProject: vi.fn(),
	removeProject: vi.fn(),
	pickDirectory: vi.fn(),
	ensureProjectTrust: vi.fn(),
}));
vi.mock("../api", () => ({ getPi: () => pi }));

import { useProjectsStore } from "./projects";

const LEGACY_KEY = "pi-desktop.projects";
const roster = (projects: string[], legacyImported: boolean) => ({ projects, legacyImported });

beforeEach(() => {
	localStorage.clear();
	useProjectsStore.setState({ allSessions: [], addedProjects: [], selectedCwd: null, loaded: false });
	pi.listAllSessions.mockResolvedValue([]);
	pi.getDailyDir.mockResolvedValue("/home/u/.drone/daily");
	pi.ensureProjectTrust.mockResolvedValue(true);
});
afterEach(() => vi.clearAllMocks());

describe("项目名册迁移（localStorage → 后端）", () => {
	it("首次启动：旧名册导入后端，回读带完成标记后删掉 localStorage", async () => {
		localStorage.setItem(LEGACY_KEY, JSON.stringify(["/work/a", "/work/b"]));
		pi.listProjects.mockResolvedValue(roster([], false));
		pi.importLegacyProjects.mockResolvedValue(roster(["/work/a", "/work/b"], true));
		await useProjectsStore.getState().load();
		expect(pi.importLegacyProjects).toHaveBeenCalledExactlyOnceWith(["/work/a", "/work/b"]);
		expect(useProjectsStore.getState().addedProjects).toEqual(["/work/a", "/work/b"]);
		expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
	});

	it("导入失败：保留 localStorage 下次重试，这次照样显示旧项目", async () => {
		localStorage.setItem(LEGACY_KEY, JSON.stringify(["/work/a"]));
		pi.listProjects.mockResolvedValue(roster(["/work/c"], false));
		pi.importLegacyProjects.mockRejectedValueOnce(new Error("disk full"));
		vi.spyOn(console, "error").mockReturnValue(undefined);
		await useProjectsStore.getState().load();
		expect(useProjectsStore.getState().addedProjects).toEqual(["/work/c", "/work/a"]);
		expect(localStorage.getItem(LEGACY_KEY)).toBe(JSON.stringify(["/work/a"]));

		pi.importLegacyProjects.mockResolvedValue(roster(["/work/c", "/work/a"], true));
		await useProjectsStore.getState().load();
		expect(pi.importLegacyProjects).toHaveBeenLastCalledWith(["/work/a"]);
		expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
	});

	it("回读没有完成标记：不删 localStorage", async () => {
		localStorage.setItem(LEGACY_KEY, JSON.stringify(["/work/a"]));
		pi.listProjects.mockResolvedValue(roster([], false));
		pi.importLegacyProjects.mockResolvedValue(roster(["/work/a"], false));
		vi.spyOn(console, "error").mockReturnValue(undefined);
		await useProjectsStore.getState().load();
		expect(localStorage.getItem(LEGACY_KEY)).not.toBeNull();
	});

	it("名册读不到（文件损坏）：会话列表照常显示，旧项目照样在、localStorage 保留", async () => {
		const sessions = [{ sessionId: "s1", cwd: "/work/s", createdAt: 1 }];
		localStorage.setItem(LEGACY_KEY, JSON.stringify(["/work/a"]));
		pi.listAllSessions.mockResolvedValue(sessions);
		pi.listProjects.mockRejectedValue(new Error("drone-projects.json has an unexpected shape"));
		vi.spyOn(console, "error").mockReturnValue(undefined);
		await useProjectsStore.getState().load();
		expect(useProjectsStore.getState()).toMatchObject({ allSessions: sessions, addedProjects: ["/work/a"] });
		expect(pi.importLegacyProjects).not.toHaveBeenCalled();
		expect(localStorage.getItem(LEGACY_KEY)).toBe(JSON.stringify(["/work/a"]));
	});

	it("已导入过：不再导入，只清掉残留的旧数据", async () => {
		localStorage.setItem(LEGACY_KEY, JSON.stringify(["/work/a"]));
		pi.listProjects.mockResolvedValue(roster(["/work/a"], true));
		await useProjectsStore.getState().load();
		expect(pi.importLegacyProjects).not.toHaveBeenCalled();
		expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
	});
});

describe("添加 / 删除项目走后端名册", () => {
	it("添加：先走信任确认，再登记，选中 realpath 后的根，不写 localStorage", async () => {
		pi.pickDirectory.mockResolvedValue("/tmp/proj");
		pi.addProject.mockResolvedValue({
			root: "/private/tmp/proj",
			roster: roster(["/private/tmp/proj"], true),
		});
		await useProjectsStore.getState().addProject();
		expect(pi.ensureProjectTrust).toHaveBeenCalledWith("/tmp/proj");
		expect(pi.addProject).toHaveBeenCalledWith("/tmp/proj");
		expect(useProjectsStore.getState()).toMatchObject({
			addedProjects: ["/private/tmp/proj"],
			selectedCwd: "/private/tmp/proj",
		});
		expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
	});

	it("删除：从名册移除", async () => {
		useProjectsStore.setState({ addedProjects: ["/work/a", "/work/b"] });
		pi.removeProject.mockResolvedValue(roster(["/work/b"], true));
		await useProjectsStore.getState().deleteProject("/work/a");
		expect(pi.removeProject).toHaveBeenCalledExactlyOnceWith("/work/a");
		expect(useProjectsStore.getState().addedProjects).toEqual(["/work/b"]);
	});
});
