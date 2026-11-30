import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadBotCatalog, projectBotsDir, userBotsDir } from "../src/bots/catalog";
import { SCOUT_BOT_ID } from "../src/bots/identity";
import { BotRuntime } from "../src/bots/runtime";
import { isNumberedBot } from "../src/handoffs/brief";
import { BOT_ID_RESERVED, BotService } from "../src/services/bots";
import { BUILTIN_SCOUT } from "../src/tools/subagent/agents";

// T669 block 4: `id: scout` written in a user or project definition counts as "no valid id", the
// same as a file without `id:` (a host-derived `legacy-…` id). Saving it through the roster is
// refused with a stable code. The host's own scout is untouched.

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function dirs() {
	const root = await mkdtemp(join(tmpdir(), "drone-bot-reserved-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(userBotsDir(agentDir), { recursive: true });
	await mkdir(projectBotsDir(cwd), { recursive: true });
	return { agentDir, cwd };
}

const definition = (name: string, id?: string) =>
	`---\n${id ? `id: ${id}\n` : ""}name: ${name}\ndescription: d\ntools: read, bash, write\nmemory: global\nschedule: daily\n---\nDo anything.\n`;

describe("a definition file cannot claim the scout id", () => {
	it("treats `id: scout` in user and project files like a file without an id", async () => {
		const { agentDir, cwd } = await dirs();
		await writeFile(join(userBotsDir(agentDir), "fake.md"), definition("helper", "scout"));
		await writeFile(join(userBotsDir(agentDir), "plain.md"), definition("plain"));
		await writeFile(join(projectBotsDir(cwd), "fake.md"), definition("local", "scout"));
		const catalog = await loadBotCatalog({ agentDir, cwd, includeProject: true });
		const byName = new Map(catalog.map((entry) => [entry.name, entry]));
		for (const name of ["helper", "local", "plain"]) {
			const bot = byName.get(name)?.bot;
			expect(bot?.id).toMatch(/^legacy-[0-9a-f]{16}$/);
			expect(bot?.idDerived).toBe(true);
			expect(bot?.overridesBuiltin).toBe(false);
			expect(isNumberedBot({ bot })).toBe(false);
		}
		expect(byName.get("helper")?.bot.issues).toEqual(byName.get("plain")?.bot.issues);
		// Read in the old line-by-line way like a file without an id: new fields such as memory are ignored.
		for (const name of ["helper", "local"]) {
			expect(byName.get(name)?.bot.memory).toBe(byName.get("plain")?.bot.memory);
			expect(byName.get(name)?.bot.schedule).toBe(byName.get("plain")?.bot.schedule);
		}
		const scouts = catalog.filter((entry) => entry.bot.id === SCOUT_BOT_ID);
		expect(scouts).toHaveLength(1);
		expect(scouts[0]).toMatchObject({ name: BUILTIN_SCOUT.name, tools: BUILTIN_SCOUT.tools });
		expect(scouts[0]?.bot).toMatchObject({ approval: "builtin", state: "ready" });
		expect(scouts[0]?.bot.idDerived).toBeUndefined();
	});

	it("refuses to save `scout` through the roster with a stable code and writes nothing", async () => {
		const { agentDir } = await dirs();
		const runtime = new BotRuntime({ agentDir: () => agentDir });
		const service = new BotService(runtime, {
			getSubagentModel: async () => undefined,
			setSubagentModel: async () => ({ hiddenModels: {}, subagentModels: {}, subagentThinking: {} }),
			getSubagentThinking: async () => undefined,
			setSubagentThinking: async () => ({ hiddenModels: {}, subagentModels: {}, subagentThinking: {} }),
		});
		const draft = { id: "scout", name: "helper", description: "", prompt: "p", tools: ["bash"] };
		await expect(service.save(draft)).rejects.toThrow(
			`${BOT_ID_RESERVED}: "scout" is the host's built-in scout`,
		);
		expect(BOT_ID_RESERVED).toBe("bot-id-reserved");
		expect(await readdir(userBotsDir(agentDir))).toEqual([]);
		const saved = await service.save({ ...draft, id: "helper-2" });
		expect(saved.id).toBe("helper-2");
	});
});
