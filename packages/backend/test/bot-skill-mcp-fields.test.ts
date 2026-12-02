import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BotEntry } from "../src/bots/catalog";
import { type BotMeta, parseBotFile } from "../src/bots/definition";
import { serializeDefinition } from "../src/bots/definition-file";
import { childSkills } from "../src/bots/dispatch";
import { mainBotLayers } from "../src/bots/main-bot";
import { BotRuntime } from "../src/bots/runtime";
import { sessionSkills } from "../src/project/trust-loader";
import { BotService } from "../src/services/bots";
import { DefaultResourceLoader, SettingsManager } from "../src/session-engine/sdk";

// Bot definition fields mcpServers / skills: parsing, saving, summaries, and which skills a session gets.

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-bot-skills-")));
	roots.push(root);
	return root;
}

const file = (header: string) => `---\nid: helper\nname: helper\n${header}\n---\n\nHelp.`;
const base = { id: "helper", name: "helper", description: "", prompt: "Help.", tools: ["read"] };

describe("definition file fields", () => {
	it("parses mcpServers and skills lists; unknown skill names stay, duplicates collapse", () => {
		const parsed = parseBotFile(
			file("mcpServers: [docs, web]\nskills:\n  - pdf\n  - not-installed\n  - pdf"),
		);
		expect(parsed.issues).toEqual([]);
		expect(parsed.fields).toMatchObject({ mcpServers: ["docs", "web"], skills: ["pdf", "not-installed"] });
	});

	it("missing fields mean all; an empty skills list means none", () => {
		expect(parseBotFile(file("")).fields).not.toHaveProperty("skills");
		expect(parseBotFile(file("")).fields).not.toHaveProperty("mcpServers");
		expect(parseBotFile(file("skills: []")).fields?.skills).toEqual([]);
	});

	it.each([["skills:\n  nested: map"], ["skills:\n  - [a, b]"], ["skills: null"]])(
		"reports %s as field-type",
		(header) => {
			expect(parseBotFile(file(header)).issues).toContainEqual({
				code: "field-type",
				params: { field: "skills", expected: "list" },
			});
		},
	);

	it("round-trips both lists and leaves defaults out of the file", () => {
		const plain = serializeDefinition({ ...base, mcpServers: [] });
		expect(plain).not.toMatch(/mcpServers|skills/);
		const written = serializeDefinition({ ...base, mcpServers: ["docs"], skills: ["pdf", "x"] });
		expect(parseBotFile(written)).toMatchObject({
			issues: [],
			fields: { mcpServers: ["docs"], skills: ["pdf", "x"] },
		});
		expect(parseBotFile(serializeDefinition({ ...base, skills: [] })).fields?.skills).toEqual([]);
	});
});

function botSetup() {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	mkdirSync(join(agentDir, "agents"), { recursive: true });
	const runtime = new BotRuntime({ agentDir: () => agentDir });
	const none = { hiddenModels: {}, subagentModels: {}, subagentThinking: {} };
	const models = {
		getSubagentModel: async () => undefined,
		setSubagentModel: async () => none,
		getSubagentThinking: async () => undefined,
		setSubagentThinking: async () => none,
	};
	return { agentDir, service: new BotService(runtime, models) };
}

describe("saving and listing", () => {
	it("summaries carry the lists only when the file has them", async () => {
		const { service } = botSetup();
		const plain = await service.save({ name: "plain", description: "", prompt: "p", tools: [] });
		expect(plain).not.toHaveProperty("mcpServers");
		expect(plain).not.toHaveProperty("skills");
		const scoped = await service.save({
			name: "scoped",
			description: "",
			prompt: "p",
			tools: [],
			mcpServers: ["docs"],
			skills: [],
		});
		const listed = (await service.list({})).find((bot) => bot.id === scoped.id);
		expect(listed).toMatchObject({ mcpServers: ["docs"], skills: [] });
	});

	it("a hand-written mcpServers list shows in the summary and survives a save that passes it back", async () => {
		const { agentDir, service } = botSetup();
		const path = join(agentDir, "agents", "helper.md");
		writeFileSync(path, file("mcpServers: [docs, web]\nskills: [pdf]"));
		const detail = await service.get({ id: "helper" });
		expect(detail).toMatchObject({ mcpServers: ["docs", "web"], skills: ["pdf"] });
		if (!detail) throw new Error("helper missing");
		const { mcpServers, skills } = detail;
		await service.save({ ...base, description: "edited", mcpServers, skills });
		expect(parseBotFile(readFileSync(path, "utf8")).fields).toMatchObject({
			description: "edited",
			mcpServers: ["docs", "web"],
			skills: ["pdf"],
		});
	});
});

/** 用户级与项目级各放两个技能，按子会话 / 主会话的选项真实加载一遍。 */
function skillWorld() {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	const project = join(root, "project");
	const skill = (dir: string, name: string) => {
		mkdirSync(join(dir, name), { recursive: true });
		writeFileSync(
			join(dir, name, "SKILL.md"),
			`---\nname: ${name}\ndescription: ${name} skill\n---\n\nDo ${name}.`,
		);
		return join(dir, name, "SKILL.md");
	};
	skill(join(agentDir, "skills"), "user-a");
	skill(join(agentDir, "skills"), "user-b");
	skill(join(project, ".pi", "skills"), "project-a");
	const playbook = skill(join(root, "bundled"), "playbook");
	// 宿主追加的技能目录（如 drone-ui-plugin）
	const appDir = join(root, "app-skills");
	skill(appDir, "app-ui");
	const load = async (
		trusted: boolean,
		options: Pick<ConstructorParameters<typeof DefaultResourceLoader>[0], "noSkills" | "skillsOverride">,
		additionalSkillPaths: string[] = [],
	) => {
		const settingsManager = SettingsManager.create(project, agentDir, { projectTrusted: trusted });
		const loader = new DefaultResourceLoader({
			cwd: project,
			agentDir,
			settingsManager,
			noExtensions: true,
			noPromptTemplates: true,
			additionalSkillPaths,
			...options,
		});
		await loader.reload();
		return loader.getSkills().skills.map((loaded) => loaded.name);
	};
	return { load, agentDir, playbook, appDir };
}

const bot = (fields: Partial<BotMeta> = {}): BotMeta => ({
	id: "helper",
	state: "ready",
	issues: [],
	approval: "approved",
	confirmedBefore: false,
	main: false,
	overridesBuiltin: false,
	...fields,
});

describe("a bot child session's skills", () => {
	it("without a skills field (or with an empty one) loads none, as before; scout and identity-less too", async () => {
		const { load } = skillWorld();
		expect(await load(true, childSkills(bot()))).toEqual([]);
		expect(await load(true, childSkills(bot({ skills: [] })))).toEqual([]);
		expect(await load(true, childSkills(undefined))).toEqual([]);
		expect(await load(true, childSkills(bot({ id: "scout" })))).toEqual([]);
	});

	it("with a skills list gets exactly those (unknown names harmless); project ones only when trusted", async () => {
		const { load } = skillWorld();
		const listed = childSkills(bot({ skills: ["user-b", "project-a", "gone"] }));
		expect((await load(true, listed)).sort()).toEqual(["project-a", "user-b"]);
		expect(await load(false, listed)).toEqual(["user-b"]);
	});
});

describe("the main session follows the main bot's skills", () => {
	const mainEntry = (skills?: string[]): BotEntry => ({
		name: "Main",
		description: "",
		tools: [],
		systemPrompt: "Lead.",
		source: "user",
		bot: bot({ id: "main", main: true, ...(skills ? { skills } : {}) }),
	});

	it("without a skills field keeps every skill, app-added and playbooks included", async () => {
		const { load, agentDir, playbook, appDir } = skillWorld();
		const layers = await mainBotLayers({ mainBot: async () => mainEntry(), agentDir: () => agentDir });
		expect(layers).not.toHaveProperty("skills");
		const own = [playbook];
		const override = sessionSkills("/", agentDir, { own, appPaths: [appDir] });
		const names = await load(true, override ? { skillsOverride: override } : {}, [appDir, ...own]);
		expect(names).toEqual(expect.arrayContaining(["user-a", "user-b", "project-a", "app-ui", "playbook"]));
		expect(sessionSkills("/", agentDir, { own: [], appPaths: [appDir] })).toBeUndefined();
	});

	it("with a list keeps only those plus app-added skills and the main bot's playbooks", async () => {
		const { load, agentDir, playbook, appDir } = skillWorld();
		const layers = await mainBotLayers({
			mainBot: async () => mainEntry(["user-a"]),
			agentDir: () => agentDir,
		});
		expect(layers.skills).toEqual(["user-a"]);
		const own = [playbook];
		const scope = { own, appPaths: [appDir], ...(layers.skills ? { allow: layers.skills } : {}) };
		const names = await load(true, { skillsOverride: sessionSkills("/", agentDir, scope) }, [appDir, ...own]);
		expect(names.sort()).toEqual(["app-ui", "playbook", "user-a"]);
	});
});
