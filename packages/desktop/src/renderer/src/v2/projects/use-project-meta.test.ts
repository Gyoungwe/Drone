// @vitest-environment jsdom
import type { ProjectMeta } from "@drone/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDailyDirForTest } from "../../lib/daily";
import { migrateLocalProjectMeta, setProjectMeta, useProjectSpaceStore } from "./use-project-meta";

const KEY = "drone.v2.projects";
const DAILY = "/home/.drone/daily";

function makePi(remote: Record<string, ProjectMeta>, rejected: Set<string>) {
	return {
		getDailyDir: vi.fn(async () => DAILY),
		getProjectMeta: vi.fn(async (cwd: string): Promise<ProjectMeta> => remote[cwd] ?? {}),
		setProjectMeta: vi.fn(async (cwd: string, patch: ProjectMeta): Promise<ProjectMeta> => {
			if (rejected.has(cwd)) throw new Error("项目未信任");
			return { ...remote[cwd], ...patch };
		}),
	};
}

beforeEach(() => {
	localStorage.clear();
	setDailyDirForTest(DAILY);
	useProjectSpaceStore.setState({ meta: {}, pending: {}, archived: {}, migration: "idle" });
});
afterEach(() => vi.unstubAllGlobals());

describe("课题元数据走后端", () => {
	it("本机旧元数据一次性迁到后端：成功的删本机副本，失败的保留，后端已有字段不覆盖，日常空间丢弃", async () => {
		localStorage.setItem(
			KEY,
			JSON.stringify({
				meta: {
					"/work/alpha": { description: "旧简介", stage: "分析" },
					"/work/beta": { stage: "写作" },
					[DAILY]: { stage: "日常" },
				},
				archived: { "/work/old": 1 },
			}),
		);
		const pi = makePi({ "/work/alpha": { stage: "后端阶段" } }, new Set(["/work/beta"]));
		vi.stubGlobal("pi", pi);

		await migrateLocalProjectMeta();

		expect(pi.setProjectMeta).toHaveBeenCalledWith("/work/alpha", { description: "旧简介" });
		expect(pi.setProjectMeta).not.toHaveBeenCalledWith(DAILY, expect.anything());
		expect(JSON.parse(localStorage.getItem(KEY) ?? "{}")).toEqual({
			meta: { "/work/beta": { stage: "写作" } },
			archived: { "/work/old": 1 },
		});
		expect(useProjectSpaceStore.getState().meta["/work/alpha"]).toEqual({
			stage: "后端阶段",
			description: "旧简介",
		});
		expect(useProjectSpaceStore.getState().migration).toBe("done");
	});

	it("每次运行只迁一次；没有本机数据时不写 localStorage", async () => {
		const pi = makePi({}, new Set());
		vi.stubGlobal("pi", pi);
		await migrateLocalProjectMeta();
		await migrateLocalProjectMeta();
		expect(localStorage.getItem(KEY)).toBeNull();
		expect(pi.getProjectMeta).not.toHaveBeenCalled();
	});

	it("写入失败照常抛出，缓存不变", async () => {
		vi.stubGlobal("pi", makePi({}, new Set(["/work/alpha"])));
		await expect(setProjectMeta("/work/alpha", { stage: "x" })).rejects.toThrow("项目未信任");
		expect(useProjectSpaceStore.getState().meta).toEqual({});
	});
});
