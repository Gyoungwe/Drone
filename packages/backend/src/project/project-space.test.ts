import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StorageRegistry } from "../storage/registry";
import { canonical } from "./project-roster";
import { createProjectSpaceService, loadProjectSpaceAliases, PROJECT_SPACE_FILE } from "./project-space";

const failRename = vi.hoisted(() => ({ on: false, beforeWrite: undefined as (() => void) | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
			failRename.beforeWrite?.();
			return actual.writeFile(...args);
		},
		rename: async (from: string, to: string) => {
			if (failRename.on) throw new Error("simulated crash before rename");
			return actual.rename(from, to);
		},
	};
});

const dirs = { base: "", project: "" };
const trusted = new Set<string>();
const registered = new Set<string>();
const spaceWith = (places: { home?: string; dailyDir?: string } = {}) =>
	createProjectSpaceService({
		isTrusted: (root) => trusted.has(root),
		isRegistered: async (root) => registered.has(root),
		listHostIds: async () => ["hpc-1", "local"],
		storage: new StorageRegistry(),
		...places,
	});
const service = spaceWith();
const metaPath = () => join(dirs.project, ".pi", PROJECT_SPACE_FILE);
const readJson = () => JSON.parse(readFileSync(metaPath(), "utf8"));

beforeEach(() => {
	dirs.base = mkdtempSync(join(tmpdir(), "drone-project-space-"));
	dirs.project = join(dirs.base, "project");
	mkdirSync(dirs.project);
	trusted.clear();
	trusted.add(realpathSync(dirs.project));
	registered.clear();
	registered.add(realpathSync(dirs.project));
	failRename.on = false;
	failRename.beforeWrite = undefined;
});
afterEach(() => rmSync(dirs.base, { recursive: true, force: true }));

describe("project space metadata", () => {
	it("reads an empty object when the file does not exist", async () => {
		expect(await service.get(dirs.project)).toEqual({});
	});

	it("writes, reads back and clears fields", async () => {
		const meta = {
			description: "  单细胞图谱  ",
			stage: "数据分析",
			defaultHost: "hpc-1",
			botIds: ["scout", "scout"],
		};
		expect(await service.set(dirs.project, meta)).toEqual({
			description: "单细胞图谱",
			stage: "数据分析",
			defaultHost: "hpc-1",
			botIds: ["scout"],
		});
		expect(readJson()).toMatchObject({ v: 1, description: "单细胞图谱" });
		expect(await service.set(dirs.project, { stage: "", botIds: [] })).toEqual({
			description: "单细胞图谱",
			defaultHost: "hpc-1",
		});
		expect(await service.get(dirs.project)).toEqual({ description: "单细胞图谱", defaultHost: "hpc-1" });
	});

	it("persists only explicitly registered alias directories", async () => {
		const alias = join(dirs.base, "shared-topic");
		mkdirSync(alias);
		expect(await service.set(dirs.project, { aliases: [alias] })).toEqual({ aliases: [canonical(alias)] });
		expect(await service.get(dirs.project)).toEqual({ aliases: [canonical(alias)] });
		expect(readJson().aliases).toEqual([canonical(alias)]);
	});

	it("loads aliases only from trusted and registered project metadata", async () => {
		const alias = join(dirs.base, "shared-topic");
		const missing = join(dirs.base, "not-created");
		mkdirSync(alias);
		await service.set(dirs.project, { aliases: [alias, missing] });
		const options = {
			isTrusted: (root: string) => trusted.has(root),
			isRegistered: async (root: string) => registered.has(root),
			home: `${dirs.base}/home`,
			dailyDir: `${dirs.base}/daily`,
		};
		expect(await loadProjectSpaceAliases(dirs.project, options)).toEqual([realpathSync(alias)]);
		expect(
			await loadProjectSpaceAliases(dirs.project, { ...options, isRegistered: async () => false }),
		).toEqual([]);
		trusted.clear();
		expect(await loadProjectSpaceAliases(dirs.project, options)).toEqual([]);
	});

	it("keeps unknown fields untouched", async () => {
		mkdirSync(join(dirs.project, ".pi"));
		writeFileSync(metaPath(), JSON.stringify({ v: 1, stage: "构思", future: { a: [1, 2] } }));
		await service.set(dirs.project, { description: "新简介" });
		expect(readJson()).toEqual({ v: 1, stage: "构思", future: { a: [1, 2] }, description: "新简介" });
		expect(await service.get(dirs.project)).toEqual({ stage: "构思", description: "新简介" });
	});
});

describe("project space boundaries", () => {
	it("reads empty and refuses writes for untrusted projects", async () => {
		await service.set(dirs.project, { stage: "写作" });
		trusted.clear();
		expect(await service.get(dirs.project)).toEqual({});
		await expect(service.set(dirs.project, { stage: "投稿" })).rejects.toThrow(/未信任/);
		expect(readJson().stage).toBe("写作");
	});

	it("rejects .. paths and symlink escapes", async () => {
		await expect(service.get(`${dirs.project}/../project`)).rejects.toThrow(/\.\./);
		await expect(service.set(`${dirs.project}/../project`, { stage: "x" })).rejects.toThrow(/\.\./);
		const outside = join(dirs.base, "outside");
		mkdirSync(outside);
		symlinkSync(outside, join(dirs.project, ".pi"));
		await expect(service.set(dirs.project, { stage: "x" })).rejects.toThrow(/符号链接/);
		await expect(service.get(dirs.project)).rejects.toThrow(/符号链接/);
		expect(readdirSync(outside)).toEqual([]);
	});

	it("rejects a metadata file that is a symlink", async () => {
		mkdirSync(join(dirs.project, ".pi"));
		const outsideFile = join(dirs.base, "outside.json");
		writeFileSync(outsideFile, JSON.stringify({ v: 1 }));
		symlinkSync(outsideFile, metaPath());
		await expect(service.set(dirs.project, { stage: "x" })).rejects.toThrow(/符号链接/);
		expect(JSON.parse(readFileSync(outsideFile, "utf8"))).toEqual({ v: 1 });
	});
});

describe("project space only for registered projects", () => {
	it("reads empty and refuses writes for a trusted folder that was never added", async () => {
		await service.set(dirs.project, { stage: "写作" });
		registered.clear();
		expect(await service.get(dirs.project)).toEqual({});
		await expect(service.set(dirs.project, { stage: "投稿" })).rejects.toThrow(/未添加进 Drone/);
		expect(readJson().stage).toBe("写作");
	});

	it("refuses the home folder and its parents even when registered", async () => {
		const home = join(dirs.project, "home");
		mkdirSync(home);
		for (const root of [home, dirs.project]) {
			const real = realpathSync(root);
			trusted.add(real);
			registered.add(real);
			await expect(spaceWith({ home }).set(root, { stage: "x" })).rejects.toThrow(/家目录/);
			expect(await spaceWith({ home }).get(root)).toEqual({});
		}
		expect(readdirSync(home)).toEqual([]);
		expect(readdirSync(dirs.project)).toEqual(["home"]);
	});

	it("refuses the daily space and folders inside it even when registered", async () => {
		const inner = join(dirs.project, "inner");
		mkdirSync(inner);
		for (const root of [dirs.project, inner]) {
			trusted.add(realpathSync(root));
			registered.add(realpathSync(root));
			await expect(spaceWith({ dailyDir: dirs.project }).set(root, { stage: "x" })).rejects.toThrow(
				/日常空间/,
			);
		}
		expect(readdirSync(dirs.project)).toEqual(["inner"]);
	});
});

describe("project space write races", () => {
	// 写入边界：检查之后、rename 之前把 .pi 换成指向项目外的链接，不得写到外面
	it("refuses to commit when .pi is swapped for a symlink after the check", async () => {
		await service.set(dirs.project, { stage: "实验" });
		const outside = join(dirs.base, "outside");
		mkdirSync(outside);
		failRename.beforeWrite = () => {
			failRename.beforeWrite = undefined;
			renameSync(join(dirs.project, ".pi"), join(dirs.project, "pi-moved"));
			symlinkSync(outside, join(dirs.project, ".pi"));
		};
		await expect(service.set(dirs.project, { stage: "投稿" })).rejects.toThrow(/符号链接/);
		expect(readdirSync(outside)).toEqual([]);
	});

	it("keeps every one of three concurrent writes", async () => {
		await Promise.all([
			service.set(dirs.project, { stage: "实验" }),
			service.set(dirs.project, { description: "简介" }),
			service.set(dirs.project, { botIds: ["scout"] }),
		]);
		expect(await service.get(dirs.project)).toEqual({
			stage: "实验",
			description: "简介",
			botIds: ["scout"],
		});
	});
});

describe("project space field limits", () => {
	it("rejects a default host that is not in the roster", async () => {
		await expect(service.set(dirs.project, { defaultHost: "ghost" })).rejects.toThrow(/主机名册/);
		await service.set(dirs.project, { defaultHost: "local" });
		await expect(service.set(dirs.project, { defaultHost: "ghost" })).rejects.toThrow(/主机名册/);
		expect(await service.get(dirs.project)).toEqual({ defaultHost: "local" });
	});

	it("rejects values over the limits", async () => {
		await expect(service.set(dirs.project, { description: "长".repeat(501) })).rejects.toThrow(/限制/);
		await expect(service.set(dirs.project, { stage: "阶".repeat(33) })).rejects.toThrow(/限制/);
		await expect(service.set(dirs.project, { stage: "两\n行" })).rejects.toThrow(/限制/);
		await expect(service.set(dirs.project, { botIds: ["Bad_ID"] })).rejects.toThrow(/限制/);
		const many = Array.from({ length: 21 }, (_, i) => `bot-${i}`);
		await expect(service.set(dirs.project, { botIds: many })).rejects.toThrow(/限制/);
		expect(await service.get(dirs.project)).toEqual({});
	});

	it("refuses to overwrite a corrupted or newer-version file", async () => {
		mkdirSync(join(dirs.project, ".pi"));
		writeFileSync(metaPath(), "{not json");
		await expect(service.get(dirs.project)).rejects.toThrow(/损坏/);
		await expect(service.set(dirs.project, { stage: "x" })).rejects.toThrow(/损坏/);
		writeFileSync(metaPath(), JSON.stringify({ v: 2, stage: "x" }));
		await expect(service.set(dirs.project, { stage: "y" })).rejects.toThrow();
		expect(readJson()).toEqual({ v: 2, stage: "x" });
	});

	it("leaves the original file intact when a write is interrupted", async () => {
		await service.set(dirs.project, { description: "原简介", stage: "实验" });
		const before = readFileSync(metaPath(), "utf8");
		failRename.on = true;
		await expect(service.set(dirs.project, { description: "新简介" })).rejects.toThrow(/simulated crash/);
		expect(readFileSync(metaPath(), "utf8")).toBe(before);
		expect(readdirSync(join(dirs.project, ".pi"))).toEqual([PROJECT_SPACE_FILE]);
		failRename.on = false;
		expect(await service.get(dirs.project)).toEqual({ description: "原简介", stage: "实验" });
	});
});
