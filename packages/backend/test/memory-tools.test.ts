import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionMemoryTools } from "../src/bots/bot-memory";
import { memoryLedger } from "../src/memory/ledger";
import { dailyWorkspaceDir, decideMemoryPlacement, placeByRules } from "../src/memory/placement";
import { MemoryStore } from "../src/memory/store";
import { memoryDir } from "../src/project/project-memory";
import { canonicalProjectId } from "../src/project-id";
import { makeMemoryExtension } from "../src/session-engine/harness/memory";
import type { ToolDefinition } from "../src/session-engine/sdk";
import { makeMemoryNoteTool } from "../src/tools/memory-note";
import { type MemoryToolHost, makeOwnedMemorySaveTool } from "../src/tools/memory-save";

// T661 acceptance 2 (author comes from the session, never from parameters), 3 (through the tools)
// and 8 (default layer, requested layer, no project → global, placement is a replaceable pure function).

const roots: string[] = [];
const stores: MemoryStore[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	vi.unstubAllEnvs();
});

function world() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-mem-tools-")));
	roots.push(root);
	const project = join(root, "project");
	mkdirSync(project);
	const store = new MemoryStore(join(root, "agent", "memory", "memory.db"));
	stores.push(store);
	return { root, project, store };
}

/** 宿主身份：sessionId → bot（就是 T657 的 identityForSession 的结果）。 */
function host(store: MemoryStore, bots: Record<string, { botId: string; layer?: "project" | "global" }>) {
	const value: MemoryToolHost = {
		store: () => store,
		writer: async (sessionId) => {
			const bot = bots[sessionId];
			return bot
				? { author: `bot:${bot.botId}`, ...(bot.layer ? { botDefault: bot.layer } : {}) }
				: undefined;
		},
	};
	return value;
}

const ctx = (cwd: string, sessionId: string) => ({
	cwd,
	isProjectTrusted: () => true,
	sessionManager: { getSessionId: () => sessionId },
});
type Details = { file: string; layer?: string; renamed?: boolean; removed?: boolean; id: number };
type Exec = (
	params: Record<string, unknown>,
	cwd: string,
	sessionId: string,
) => Promise<{ details: Details }>;
const runner =
	(tool: ToolDefinition): Exec =>
	(params, cwd, sessionId) =>
		tool.execute("t", params as never, undefined, undefined, ctx(cwd, sessionId) as never) as Promise<{
			details: Details;
		}>;

describe("the author comes from the session identity", () => {
	it("ignores any author passed as a parameter and writes the session's bot", async () => {
		const { project, store } = world();
		const save = runner(
			makeOwnedMemorySaveTool(host(store, { s1: { botId: "analysis" } })) as ToolDefinition,
		);
		const note = runner(makeMemoryNoteTool(host(store, { s1: { botId: "analysis" } })) as ToolDefinition);
		const saved = await save(
			{ type: "feedback", name: "图表风格", body: "用 ggplot2", author: "user", claim: "fact" },
			project,
			"s1",
		);
		const text = readFileSync(join(memoryDir(project), saved.details.file), "utf8");
		expect(text).toContain("author: bot:analysis");
		expect(text).not.toContain("author: user");
		// memory_note's schema has additionalProperties:false (the SDK rejects an author key before execute);
		// even when execute is reached directly, the key is never read.
		const ok = await note({ title: "S5 质量不合格", author: "user", claim: "fact" }, project, "s1");
		expect(store.find(canonicalProjectId(project), ok.details.id)?.author).toBe("bot:analysis");
	});

	it("main session writes as the main bot; hook captures are system records", async () => {
		const { project, store } = world();
		const bots = {
			identityForSession: async (id: string) =>
				id === "main-session"
					? { botId: "main", name: "main", source: "builtin" as const, role: "main" as const }
					: undefined,
			mainBot: async () => ({ bot: { memory: "project" as const } }),
		};
		const [save] = sessionMemoryTools(store, bots);
		const saved = await runner(save as ToolDefinition)(
			{ type: "user", name: "角色", body: "博士后" },
			project,
			"main-session",
		);
		expect(memoryLedger(store).listFiles("project", project)[0]).toMatchObject({
			author: "bot:main",
			file: saved.details.file,
		});
		const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
		const extension = makeMemoryExtension({ store, projectId: canonicalProjectId(project) });
		extension.factory({
			registerTool: () => undefined,
			on: (name: string, fn: never) => (handlers[name] = fn),
		} as never);
		handlers.tool_result?.(
			{
				toolCallId: "c1",
				toolName: "bash",
				input: { command: "ls" },
				content: [{ type: "text", text: "a" }],
			},
			{ isProjectTrusted: () => true, sessionManager: { getSessionId: () => "main-session" } },
		);
		expect(store.list(canonicalProjectId(project))[0]).toMatchObject({ kind: "command", author: "system" });
	});
});

describe("bots change only their own entries through the tools", () => {
	it("refuses forgetting another bot's file, system records and another bot's note", async () => {
		const { project, store } = world();
		const h = host(store, { a: { botId: "analysis" }, b: { botId: "literature" } });
		const save = runner(makeOwnedMemorySaveTool(h) as ToolDefinition);
		const note = runner(makeMemoryNoteTool(h) as ToolDefinition);
		const theirs = await save({ type: "feedback", name: "参考版本", body: "第 110 版" }, project, "b");
		const before = readFileSync(join(memoryDir(project), theirs.details.file), "utf8");
		await expect(save({ action: "forget", file: theirs.details.file }, project, "a")).rejects.toThrow(
			/memory-not-yours/,
		);
		const mine = await save({ type: "feedback", name: "参考版本", body: "我认为是第 111 版" }, project, "a");
		expect(mine.details).toMatchObject({ renamed: true });
		expect(mine.details.file).not.toBe(theirs.details.file);
		expect(readFileSync(join(memoryDir(project), theirs.details.file), "utf8")).toBe(before);
		const own = await save({ action: "forget", file: mine.details.file }, project, "a");
		expect(own.details.removed).toBe(true);
		const pid = canonicalProjectId(project);
		store.add({
			projectId: pid,
			sessionId: "x",
			sourceKey: "k",
			kind: "change",
			title: "修改 a.R",
			body: "",
		});
		const system = store.list(pid)[0];
		await expect(note({ action: "forget", id: system?.id, layer: "project" }, project, "a")).rejects.toThrow(
			/memory-not-yours/,
		);
		const other = await note({ title: "批次效应不显著" }, project, "b");
		await expect(
			note({ action: "forget", id: other.details.id, layer: "project" }, project, "a"),
		).rejects.toThrow(/memory-not-yours/);
	});
});

describe("which layer a memory goes to", () => {
	it("uses the bot default, then the requested layer; global entries are separate", async () => {
		const { project, store } = world();
		const save = runner(
			makeOwnedMemorySaveTool(
				host(store, { lit: { botId: "literature", layer: "global" } }),
			) as ToolDefinition,
		);
		const byDefault = await save({ type: "feedback", name: "常用数据库", body: "PubMed" }, project, "lit");
		expect(byDefault.details.layer).toBe("global");
		const requested = await save(
			{ type: "feedback", name: "本课题", body: "只看人类", layer: "project" },
			project,
			"lit",
		);
		expect(requested.details.layer).toBe("project");
		const ledger = memoryLedger(store);
		expect(ledger.listFiles("global", null).map((e) => e.name)).toEqual(["常用数据库"]);
		expect(ledger.listFiles("project", project).map((e) => e.name)).toEqual(["本课题"]);
		const both = await save(
			{ type: "feedback", name: "本课题", body: "全局也记一条", layer: "global" },
			project,
			"lit",
		);
		expect(both.details.renamed).toBe(false);
		expect(
			ledger
				.listFiles("global", null)
				.map((e) => e.name)
				.sort(),
		).toEqual(["常用数据库", "本课题"]);
		expect(ledger.listFiles("project", project)).toHaveLength(1);
	});
});

describe("without a project", () => {
	it("falls back to the global layer in the daily space and never creates .pi there", async () => {
		const { root, store } = world();
		vi.stubEnv("HOME", root);
		const daily = dailyWorkspaceDir();
		mkdirSync(daily, { recursive: true });
		const h = host(store, { a: { botId: "analysis", layer: "project" } });
		const saved = await runner(makeOwnedMemorySaveTool(h) as ToolDefinition)(
			{ type: "feedback", name: "习惯", body: "先看 QC", layer: "project" },
			daily,
			"a",
		);
		expect(saved.details.layer).toBe("global");
		const noted = await runner(makeMemoryNoteTool(h) as ToolDefinition)({ title: "日常笔记" }, daily, "a");
		expect(noted.details.layer).toBe("global");
		expect(existsSync(join(daily, ".pi"))).toBe(false);
		expect(() => memoryLedger(store).dirFor("project", daily)).toThrow(/project-layer-unavailable/);
	});

	it("placement is a pure, replaceable function", () => {
		const base = { text: "x", projectAvailable: true };
		expect(decideMemoryPlacement(base)).toMatchObject({ layer: "project", sensitive: false });
		expect(decideMemoryPlacement({ ...base, botDefault: "global" })).toMatchObject({
			layer: "global",
			reason: "bot-default",
		});
		expect(decideMemoryPlacement({ ...base, botDefault: "global", requested: "project" })).toMatchObject({
			layer: "project",
			reason: "requested",
		});
		expect(decideMemoryPlacement({ ...base, projectAvailable: false, requested: "project" })).toMatchObject({
			layer: "global",
			reason: "no-project",
		});
		expect(placeByRules({ ...base, requested: "global" }, true)).toMatchObject({
			layer: "project",
			sensitive: true,
		});
		expect(placeByRules({ ...base, projectAvailable: false, requested: "global" }, true)).toMatchObject({
			layer: "skip",
		});
		const input = { ...base, botDefault: "global" as const };
		expect(decideMemoryPlacement(input)).toEqual(decideMemoryPlacement(input));
	});
});
