import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_AGENTS_MAX_BYTES } from "@drone/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StorageRegistry } from "../storage/registry";
import { createProjectAgentsService, PROJECT_AGENTS_FILE } from "./project-agents";

const dirs = { base: "", project: "", home: "", daily: "" };
const trusted = new Set<string>();
const registered = new Set<string>();
const service = () =>
	createProjectAgentsService({
		isTrusted: (root) => trusted.has(root),
		isRegistered: async (root) => registered.has(root),
		storage: new StorageRegistry(),
		home: dirs.home,
		dailyDir: dirs.daily,
	});
const agentsPath = () => join(dirs.project, PROJECT_AGENTS_FILE);

beforeEach(() => {
	dirs.base = realpathSync(mkdtempSync(join(tmpdir(), "drone-project-agents-")));
	dirs.home = join(dirs.base, "home");
	dirs.project = join(dirs.home, "project");
	dirs.daily = join(dirs.home, "daily");
	mkdirSync(dirs.project, { recursive: true });
	mkdirSync(dirs.daily);
	trusted.clear();
	registered.clear();
	trusted.add(dirs.project);
	registered.add(dirs.project);
});
afterEach(() => rmSync(dirs.base, { recursive: true, force: true }));

describe("readProjectAgents", () => {
	it("reads an existing AGENTS.md and reports a missing one", async () => {
		expect(await service().read(dirs.project)).toStrictEqual({
			trusted: true,
			exists: false,
			tooLarge: false,
			text: "",
		});
		writeFileSync(agentsPath(), "# 口径\n");
		expect(await service().read(dirs.project)).toMatchObject({ exists: true, text: "# 口径\n" });
	});

	it("does not touch the disk for untrusted projects", async () => {
		writeFileSync(agentsPath(), "secret");
		trusted.clear();
		expect(await service().read(dirs.project)).toStrictEqual({
			trusted: false,
			exists: false,
			tooLarge: false,
			text: "",
		});
	});

	it("flags files over 64 KB without returning their text", async () => {
		writeFileSync(agentsPath(), "a".repeat(PROJECT_AGENTS_MAX_BYTES + 1));
		expect(await service().read(dirs.project)).toMatchObject({ exists: true, tooLarge: true, text: "" });
	});

	it("rejects symlinked AGENTS.md, .. paths, unregistered, home, system and daily roots", async () => {
		writeFileSync(join(dirs.base, "outside.md"), "outside");
		symlinkSync(join(dirs.base, "outside.md"), agentsPath());
		await expect(service().read(dirs.project)).rejects.toThrow(/符号链接/);
		await expect(service().read(`${dirs.project}/../project`)).rejects.toThrow(/\.\./);
		const other = join(dirs.home, "other");
		mkdirSync(other);
		trusted.add(other);
		await expect(service().read(other)).rejects.toThrow(/未添加进 Drone/);
		for (const root of [dirs.home, dirs.daily]) {
			registered.add(root);
			trusted.add(root);
			await expect(service().read(root)).rejects.toThrow(/不能读写 AGENTS\.md/);
		}
		await expect(service().read("/")).rejects.toThrow(/系统目录|家目录/);
	});
});

describe("writeProjectAgents", () => {
	it("writes atomically, ends with one newline and reads back", async () => {
		expect(await service().write(dirs.project, "# 口径")).toMatchObject({ exists: true, text: "# 口径\n" });
		expect(readFileSync(agentsPath(), "utf8")).toBe("# 口径\n");
		await service().write(dirs.project, "第二版\n");
		expect(readFileSync(agentsPath(), "utf8")).toBe("第二版\n");
		expect(readdirSync(dirs.project).filter((name) => name.endsWith(".tmp"))).toStrictEqual([]);
	});

	it("refuses untrusted projects and leaves the file alone", async () => {
		writeFileSync(agentsPath(), "原文\n");
		trusted.clear();
		await expect(service().write(dirs.project, "改")).rejects.toThrow(/未信任/);
		expect(readFileSync(agentsPath(), "utf8")).toBe("原文\n");
	});

	it("refuses text over 64 KB in UTF-8 bytes", async () => {
		await expect(
			service().write(dirs.project, "长".repeat(PROJECT_AGENTS_MAX_BYTES / 3 + 1)),
		).rejects.toThrow(/64 KB/);
		expect(readdirSync(dirs.project)).toStrictEqual([]);
	});

	it("refuses to write through a symlink or outside a registered project", async () => {
		const outside = join(dirs.base, "outside.md");
		writeFileSync(outside, "outside\n");
		symlinkSync(outside, agentsPath());
		await expect(service().write(dirs.project, "x")).rejects.toThrow(/符号链接/);
		expect(readFileSync(outside, "utf8")).toBe("outside\n");
		const link = join(dirs.base, "link");
		symlinkSync(dirs.daily, link);
		trusted.add(dirs.daily);
		registered.add(dirs.daily);
		await expect(service().write(link, "x")).rejects.toThrow(/日常空间/);
		await expect(service().write("relative/path", "x")).rejects.toThrow(/绝对路径/);
	});
});
