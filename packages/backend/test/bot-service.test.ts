import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BotDraft, SubagentThinkingLevel } from "@drone/shared";
import { afterEach, expect, it } from "vitest";
import { BOT_APPROVALS_FILE } from "../src/bots/approvals";
import { BotRuntime } from "../src/bots/runtime";
import { BotService } from "../src/services/bots";
import { manifestFor, SHIPPED_BOTS, SHIPPED_BOTS_DIR } from "./fixtures/bundled-bots";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function fakeModels() {
	const models = new Map<string, string>();
	const thinking = new Map<string, SubagentThinkingLevel>();
	return {
		models,
		thinking,
		getSubagentModel: async (agent: string) => models.get(agent),
		setSubagentModel: async (agent: string, ref: string | null) => {
			if (ref) models.set(agent, ref);
			else models.delete(agent);
			return { hiddenModels: {}, subagentModels: {}, subagentThinking: {} };
		},
		getSubagentThinking: async (agent: string) => thinking.get(agent),
		setSubagentThinking: async (agent: string, level: SubagentThinkingLevel | null) => {
			if (level) thinking.set(agent, level);
			else thinking.delete(agent);
			return { hiddenModels: {}, subagentModels: {}, subagentThinking: {} };
		},
	};
}

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "drone-bot-service-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	await mkdir(join(agentDir, "agents"), { recursive: true });
	const runtime = new BotRuntime({ agentDir: () => agentDir, bundled: () => SHIPPED_BOTS });
	const models = fakeModels();
	return { root, agentDir, runtime, models, service: new BotService(runtime, models) };
}

function must<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("expected a value");
	return value;
}

const draft = (overrides: Partial<BotDraft> = {}): BotDraft => ({
	name: "helper",
	description: "Helps",
	prompt: "Help the user.",
	tools: ["read"],
	...overrides,
});

it("creates a user bot with a host-generated id that is written into the file and confirmed", async () => {
	const { service } = await setup();
	const created = await service.save(draft({ memory: "project", playbooks: ["p1"] }));
	expect(created.id).toMatch(/^bot-[0-9a-f]{16}$/);
	expect(created).toMatchObject({
		source: "user",
		approval: "approved",
		state: "ready",
		memory: "project",
	});
	expect(await readFile(created.path ?? "", "utf8")).toContain(`id: "${created.id}"`);
	expect((await service.list({})).find((bot) => bot.id === created.id)?.playbooks).toEqual(["p1"]);
});

it("keeps the id on rename and moves the per-name model override to the new name", async () => {
	const { service, models, runtime } = await setup();
	const created = await service.save(draft());
	const before = must(
		await runtime.catalog(undefined, false).then((all) => all.find((b) => b.bot.id === created.id)),
	);
	const entries: unknown[] = [];
	const run = await runtime.runs.start(
		{ agent: before, cwd: "/proj" },
		{ sessionId: "child-r", sessionManager: { appendCustomEntry: (_t, data) => entries.push(data) } },
	);
	await run?.finish({ exitCode: 0, artifactPaths: {} }, false);
	models.models.set("helper", "anthropic/x");
	models.thinking.set("helper", "high");
	const renamed = await service.save(draft({ id: created.id, name: "assistant" }));
	expect(renamed.id).toBe(created.id);
	expect(renamed.name).toBe("assistant");
	expect(models.models.get("assistant")).toBe("anthropic/x");
	expect(models.models.has("helper")).toBe(false);
	expect(models.thinking.get("assistant")).toBe("high");
	// History recorded under the old name still lines up by id after the rename.
	expect((await service.runs({ botId: created.id })).runs).toMatchObject([
		{ botName: "helper", childSessionId: "child-r" },
	]);
	expect(entries).toMatchObject([{ botId: created.id, name: "helper" }]);
	expect(await runtime.identityForSession("child-r")).toMatchObject({ botId: created.id });
});

it("keeps a legacy file's derived id when it is saved through the Bots page", async () => {
	const { agentDir, service } = await setup();
	await writeFile(join(agentDir, "agents", "old.md"), "---\nname: old\n---\nOld prompt\n");
	const before = (await service.list({})).find((bot) => bot.name === "old");
	const saved = await service.save(draft({ id: before?.id, name: "old-renamed" }));
	expect(saved.id).toBe(before?.id);
	expect(saved.path).toBe(join(agentDir, "agents", "old.md"));
});

it("copies a bundled bot to a same-id user bot and returns to the bundled one after delete", async () => {
	const { service } = await setup();
	const copy = await service.copyBuiltin("literature");
	expect(copy).toMatchObject({
		id: "literature",
		source: "user",
		overridesBuiltin: true,
		approval: "approved",
	});
	expect(await service.remove("literature")).toBe(true);
	expect(await service.get({ id: "literature" })).toMatchObject({ source: "builtin" });
	await expect(service.remove("literature")).resolves.toBe(false);
	await expect(service.copyBuiltin("nope")).rejects.toThrow(/bot-not-builtin/);
});

/** A copy of the shipped bots where knowledge is a draft again (no shipped bot is a draft since T676). */
async function draftBundle(root: string) {
	const dir = join(root, "bots");
	await cp(SHIPPED_BOTS_DIR, dir, { recursive: true });
	const path = join(dir, "knowledge.md");
	await writeFile(path, (await readFile(path, "utf8")).replace("schedule: []", "schedule: []\ndraft: true"));
	return { dir, digests: manifestFor(dir) };
}

it("keeps the draft mark when a copied draft bot is edited and saved", async () => {
	const { root, agentDir, models } = await setup();
	const bundle = await draftBundle(root);
	const service = new BotService(new BotRuntime({ agentDir: () => agentDir, bundled: () => bundle }), models);
	const copy = await service.copyBuiltin("knowledge");
	expect(copy).toMatchObject({ source: "user", state: "draft" });
	await service.save(draft({ id: "knowledge", name: copy.name, prompt: "Edited role." }));
	const back = must((await service.list({})).find((bot) => bot.id === "knowledge"));
	expect(back).toMatchObject({ source: "user", state: "draft", issues: [{ code: "draft" }] });
	expect(await service.get({ id: "knowledge" })).toMatchObject({ prompt: "Edited role.", state: "draft" });
});

it("confirms exactly the content the user saw", async () => {
	const { agentDir, service } = await setup();
	await mkdir(agentDir, { recursive: true });
	await writeFile(
		join(agentDir, BOT_APPROVALS_FILE),
		JSON.stringify({ v: 1, legacyMigrated: true, approved: {} }),
	);
	const path = join(agentDir, "agents", "new.md");
	await writeFile(path, "---\nid: newbie\nname: newbie\n---\nx\n");
	const pending = (await service.list({})).find((bot) => bot.id === "newbie");
	expect(pending).toMatchObject({ approval: "pending", state: "unapproved" });
	await writeFile(path, "---\nid: newbie\nname: newbie\n---\nchanged\n");
	await expect(service.approve({ id: "newbie", digest: pending?.digest ?? "" })).rejects.toThrow(
		/bot-definition-changed/,
	);
	const fresh = (await service.list({})).find((bot) => bot.id === "newbie");
	await expect(service.approve({ id: "newbie", digest: fresh?.digest ?? "" })).resolves.toMatchObject({
		approval: "approved",
		state: "ready",
	});
});

it("refuses reserved names and bad ids, and pages the run index per bot", async () => {
	const { service, runtime } = await setup();
	await expect(service.save(draft({ name: "knowledge-navigator" }))).rejects.toThrow(/bot-name-reserved/);
	await expect(service.save(draft({ id: "Bad ID" }))).rejects.toThrow(/bot-id-invalid/);
	for (const n of [1, 2, 3])
		await runtime.index().begin({
			runId: `r${n}`,
			botId: "literature",
			botName: "literature",
			source: "builtin",
			projectDir: null,
			startedAt: n,
			status: "running",
		});
	const page = await service.runs({ botId: "literature", offset: 1, limit: 1 });
	expect(page).toEqual({ runs: [expect.objectContaining({ runId: "r2" })], total: 3, offset: 1 });
});

it("is wired into the composition root and nowhere a tool, plugin capability or route could call it", async () => {
	const { readdir, readFile: read } = await import("node:fs/promises");
	const src = resolve(import.meta.dirname, "../src");
	const files = (await readdir(src, { recursive: true })).filter(
		(file) => /\.(?:ts|mts|mjs)$/.test(file) && !/\.test\./.test(file),
	);
	const grep = async (pattern: RegExp) => {
		const hits: string[] = [];
		for (const file of files) if (pattern.test(await read(join(src, file), "utf8"))) hits.push(file);
		return hits.sort();
	};
	// The Bots service (renderer IPC only) is built by the composition root and nowhere else.
	expect(await grep(/BotService\b/)).toEqual(["create-backend.ts", "services/bots.ts"]);
	// The confirmation set is only written through BotRuntime.confirm (or recalled from a record whose
	// host signature verifies, inside bots/approvals.ts) ...
	expect(await grep(/confirmations\.(?:add|remember)\(/)).toEqual(["bots/runtime.ts"]);
	// ... which only the host dialog (after the user answered) and the Bots service call.
	expect(await grep(/bots\.confirm\(/)).toEqual(["bots/dispatch.ts", "services/bots.ts"]);
});

it("a save writes the routine's project and catch-up as the page sends them (and can clear them)", async () => {
	const { agentDir, service } = await setup();
	const path = join(agentDir, "agents", "mine.md");
	await writeFile(
		path,
		'---\nid: mine\nname: mine\ndescription: d\ntools: [read]\nschedule:\n  - {name: "nightly", task: "scan", frequency: daily, time: "07:30", enabled: true, project: "/tmp/p", catchUp: true}\n  - {name: "other", task: "x", frequency: daily, time: "09:00", enabled: true, catchUp: true}\n---\nAnswer.\n',
	);
	// The schedule editor (T671) round-trips both fields: an untouched routine keeps them, a cleared one loses them.
	const saved = await service.save(
		draft({
			id: "mine",
			name: "mine",
			schedule: [
				{
					name: "nightly",
					task: "scan",
					frequency: "daily",
					time: "07:45",
					enabled: true,
					project: "/tmp/p",
					catchUp: true,
				},
				{ name: "other", task: "x", frequency: "daily", time: "09:00", enabled: true },
			],
		}),
	);
	expect(saved.schedule).toEqual([
		{
			name: "nightly",
			task: "scan",
			frequency: "daily",
			time: "07:45",
			enabled: true,
			project: "/tmp/p",
			catchUp: true,
		},
		{ name: "other", task: "x", frequency: "daily", time: "09:00", enabled: true },
	]);
	expect((await service.get({ id: "mine" }))?.schedule).toEqual(saved.schedule);
});
