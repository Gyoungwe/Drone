import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectSpaceItem } from "@drone/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StorageRegistry } from "../storage/registry";
import { createProjectSpaceService, PROJECT_SPACE_FILE } from "./project-space";

const makeItem = (overrides: Partial<ProjectSpaceItem> = {}): ProjectSpaceItem => ({
	id: "item-1",
	title: "完成单细胞聚类注释",
	status: "todo",
	updatedAt: 1_700_000_000_000,
	...overrides,
});

const env = { base: "", project: "", daily: "" };
const trusted = new Set<string>();
const registered = new Set<string>();

const makeService = () =>
	createProjectSpaceService({
		isTrusted: (root) => trusted.has(root),
		isRegistered: async (root) => registered.has(root),
		listHostIds: async () => ["local"],
		storage: new StorageRegistry(),
		dailyDir: env.daily,
	});

beforeEach(() => {
	env.base = mkdtempSync(join(tmpdir(), "drone-project-goals-"));
	env.project = join(env.base, "study-alpha");
	env.daily = join(env.base, "daily");
	mkdirSync(env.project);
	mkdirSync(env.daily);
	trusted.clear();
	registered.clear();
	const realProject = realpathSync(env.project);
	trusted.add(realProject);
	registered.add(realProject);
});

afterEach(() => rmSync(env.base, { recursive: true, force: true }));

describe("project space goals & items persistence", () => {
	it("persists goal and items atomically with dedup, trimming, and clear semantics", async () => {
		const service = makeService();
		const saved = await service.set(env.project, {
			goal: "  完成纤维化单细胞图谱初稿与差异通路验证  ",
			items: [
				makeItem({
					id: "i-1",
					title: "  跑通 Harmony 去批次  ",
					status: "in_progress",
					doneMeans: "  UMAP 批次混合均匀  ",
					notes: "   ",
				}),
				makeItem({ id: "i-1", title: "重复 id 应被去重", status: "todo" }),
				makeItem({
					id: "i-2",
					title: "整理补充材料表 S1",
					status: "todo",
					doneMeans: "   ",
					notes: "  核对样本编号  ",
				}),
			],
		});

		expect(saved).toEqual({
			goal: "完成纤维化单细胞图谱初稿与差异通路验证",
			items: [
				{
					id: "i-1",
					title: "跑通 Harmony 去批次",
					status: "in_progress",
					doneMeans: "UMAP 批次混合均匀",
					updatedAt: 1_700_000_000_000,
				},
				{
					id: "i-2",
					title: "整理补充材料表 S1",
					status: "todo",
					notes: "核对样本编号",
					updatedAt: 1_700_000_000_000,
				},
			],
		});
		const raw = JSON.parse(readFileSync(join(env.project, ".pi", PROJECT_SPACE_FILE), "utf8"));
		expect(raw.v).toBe(1);
		expect(raw.items).toHaveLength(2);
		expect(await service.set(env.project, { goal: "   ", items: [] })).toEqual({});
		expect(await service.get(env.project)).toEqual({});
	});
});
