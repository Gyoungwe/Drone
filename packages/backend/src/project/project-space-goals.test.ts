import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectSpaceItem } from "@drone/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StorageRegistry } from "../storage/registry";
import { PROJECT_ROSTER_FILE } from "./project-roster";
import { createProjectSpaceService, PROJECT_SPACE_FILE } from "./project-space";
import {
	createProjectSpaceContextExtension,
	formatProjectSpaceContext,
	loadProjectSpaceContext,
	PROJECT_SPACE_CONTEXT_MAX_CHARS,
	PROJECT_SPACE_PROMPT_SECTION,
} from "./project-space-prompt";

const makeItem = (overrides: Partial<ProjectSpaceItem> = {}): ProjectSpaceItem => ({
	id: "item-1",
	title: "完成单细胞聚类注释",
	status: "todo",
	updatedAt: 1_700_000_000_000,
	...overrides,
});

const env = { base: "", project: "", daily: "", agentDir: "" };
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
	env.agentDir = join(env.base, "agent");
	mkdirSync(env.project);
	mkdirSync(env.daily);
	mkdirSync(join(env.agentDir, "drone"), { recursive: true });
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

describe("formatProjectSpaceContext", () => {
	it("prioritizes in_progress over todo, caps at 8 items and <= 1200 chars", () => {
		expect(formatProjectSpaceContext({})).toBeUndefined();
		expect(formatProjectSpaceContext({ items: [makeItem({ status: "done" })] })).toBeUndefined();

		const items: ProjectSpaceItem[] = [
			makeItem({ id: "t-1", title: "待办一", status: "todo" }),
			makeItem({ id: "d-1", title: "已完成项", status: "done" }),
			makeItem({ id: "p-1", title: "进行中一", status: "in_progress", doneMeans: "输出图 2" }),
			...Array.from({ length: 10 }, (_, idx) =>
				makeItem({ id: `extra-${idx}`, title: `待办扩展 ${idx}`, status: "todo" }),
			),
		];
		const text = formatProjectSpaceContext({ goal: "核心目标", items }) ?? "";
		expect(text).toContain("当前阶段目标：核心目标");
		expect(text).not.toContain("已完成项");
		expect(text.indexOf("进行中一")).toBeLessThan(text.indexOf("待办一"));
		expect(text.split("\n").filter((line) => line.startsWith("- ["))).toHaveLength(8);

		const huge =
			formatProjectSpaceContext({
				goal: "目".repeat(580),
				items: Array.from({ length: 8 }, (_, idx) =>
					makeItem({
						id: `long-${idx}`,
						title: `事项${idx}-${"标".repeat(120)}`,
						doneMeans: "验".repeat(200),
						status: idx === 0 ? "in_progress" : "todo",
					}),
				),
			}) ?? "";
		expect(huge.length).toBeGreaterThan(0);
		expect(huge.length).toBeLessThanOrEqual(PROJECT_SPACE_CONTEXT_MAX_CHARS);
	});
});

describe("loadProjectSpaceContext & extension", () => {
	it("loads only for trusted, registered, non-daily, non-symlink projects", async () => {
		await makeService().set(env.project, {
			goal: "完成主图 1-3 定稿",
			items: [makeItem({ id: "p-1", title: "重绘热图", status: "in_progress", doneMeans: "300dpi PDF" })],
		});
		writeFileSync(
			join(env.agentDir, "drone", PROJECT_ROSTER_FILE),
			JSON.stringify({ v: 1, projects: [realpathSync(env.project)] }),
		);

		const loaded = await loadProjectSpaceContext(env.project, {
			isTrusted: (root) => trusted.has(root),
			dailyDir: env.daily,
			agentDir: env.agentDir,
		});
		expect(loaded).toContain("完成主图 1-3 定稿");
		expect(loaded).toContain("重绘热图");

		expect(
			await loadProjectSpaceContext(env.project, {
				isTrusted: () => false,
				dailyDir: env.daily,
				agentDir: env.agentDir,
			}),
		).toBeUndefined();
		expect(
			await loadProjectSpaceContext(env.project, {
				isTrusted: () => true,
				isRegistered: () => false,
				dailyDir: env.daily,
				agentDir: env.agentDir,
			}),
		).toBeUndefined();

		mkdirSync(join(env.daily, ".pi"), { recursive: true });
		writeFileSync(
			join(env.daily, ".pi", PROJECT_SPACE_FILE),
			JSON.stringify({ v: 1, goal: "不应注入日常空间" }),
		);
		expect(
			await loadProjectSpaceContext(env.daily, {
				isTrusted: () => true,
				isRegistered: () => true,
				dailyDir: env.daily,
				agentDir: env.agentDir,
			}),
		).toBeUndefined();

		const symProject = join(env.base, "sym-study");
		mkdirSync(symProject);
		symlinkSync(join(env.project, ".pi"), join(symProject, ".pi"));
		expect(
			await loadProjectSpaceContext(symProject, {
				isTrusted: () => true,
				isRegistered: () => true,
				dailyDir: env.daily,
				agentDir: env.agentDir,
			}),
		).toBeUndefined();
	});
});

describe("createProjectSpaceContextExtension", () => {
	it("attaches project space context section on before_agent_start", async () => {
		await makeService().set(env.project, {
			goal: "完成主图 1-3 定稿",
			items: [makeItem({ id: "p-1", title: "重绘热图", status: "in_progress" })],
		});
		writeFileSync(
			join(env.agentDir, "drone", PROJECT_ROSTER_FILE),
			JSON.stringify({ v: 1, projects: [realpathSync(env.project)] }),
		);
		const ext = createProjectSpaceContextExtension(env.project, {
			isTrusted: (root) => trusted.has(root),
			dailyDir: env.daily,
			agentDir: env.agentDir,
		});
		let beforeStart: ((event: Record<string, unknown>) => Promise<unknown>) | undefined;
		const run = typeof ext === "function" ? ext : ext.factory;
		run({
			on: (name: string, fn: (event: Record<string, unknown>) => Promise<unknown>) => {
				if (name === "before_agent_start") beforeStart = fn;
			},
		} as never);
		const sections: Record<string, string> = {};
		await beforeStart?.({ systemPromptOptions: { sections } });
		expect(sections[PROJECT_SPACE_PROMPT_SECTION]).toContain("完成主图 1-3 定稿");
	});
});
