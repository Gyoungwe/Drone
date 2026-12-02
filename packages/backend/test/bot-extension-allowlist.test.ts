import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BotEntry } from "../src/bots/catalog";
import { parseBotFile } from "../src/bots/definition";
import { serializeDefinition } from "../src/bots/definition-file";
import { mainBotLayers } from "../src/bots/main-bot";
import { BotRuntime } from "../src/bots/runtime";
import { BotService } from "../src/services/bots";
import { mainPackageOptions, thirdPartyPackages } from "../src/session-engine/package-allowlist";
import { DefaultResourceLoader, SettingsManager } from "../src/session-engine/sdk";
import { childExtensionOptions } from "../src/tools/subagent/child-extensions";

// Bot definition field `extensions:` (third-party Pi packages): parsing, saving, and which
// package extensions a child / main session actually gets.

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "drone-bot-extensions-")));
	roots.push(root);
	return root;
}

const file = (header: string) => `---\nid: helper\nname: helper\n${header}\n---\n\nHelp.`;
const base = { id: "helper", name: "helper", description: "", prompt: "Help.", tools: ["read"] };

describe("definition file field", () => {
	it("parses a list (duplicates collapse, unknown names stay); missing stays missing", () => {
		expect(parseBotFile(file("extensions: [pi-foo, pi-foo, gone]")).fields?.extensions).toEqual([
			"pi-foo",
			"gone",
		]);
		expect(parseBotFile(file("")).fields).not.toHaveProperty("extensions");
		expect(parseBotFile(file("extensions: []")).fields?.extensions).toEqual([]);
		expect(parseBotFile(file("extensions:\n  nested: map")).issues).toContainEqual({
			code: "field-type",
			params: { field: "extensions", expected: "list" },
		});
	});

	it("round-trips and leaves a missing list out of the file", () => {
		expect(serializeDefinition(base)).not.toMatch(/extensions/);
		const written = serializeDefinition({ ...base, extensions: ["pi-foo", "/abs/local.ts"] });
		expect(parseBotFile(written).fields?.extensions).toEqual(["pi-foo", "/abs/local.ts"]);
		expect(parseBotFile(serializeDefinition({ ...base, extensions: [] })).fields?.extensions).toEqual([]);
	});

	it("shows in the summary only when written and survives a save that passes it back", async () => {
		const root = tempRoot();
		const agentDir = join(root, "agent");
		mkdirSync(join(agentDir, "agents"), { recursive: true });
		const none = { hiddenModels: {}, subagentModels: {}, subagentThinking: {} };
		const service = new BotService(new BotRuntime({ agentDir: () => agentDir }), {
			getSubagentModel: async () => undefined,
			setSubagentModel: async () => none,
			getSubagentThinking: async () => undefined,
			setSubagentThinking: async () => none,
		});
		const plain = await service.save({ name: "plain", description: "", prompt: "p", tools: [] });
		expect(plain).not.toHaveProperty("extensions");
		const path = join(agentDir, "agents", "helper.md");
		writeFileSync(path, file("extensions: [pi-foo]"));
		const detail = await service.get({ id: "helper" });
		expect(detail?.extensions).toEqual(["pi-foo"]);
		await service.save({ ...base, description: "edited", extensions: detail?.extensions });
		expect(parseBotFile(readFileSync(path, "utf8")).fields?.extensions).toEqual(["pi-foo"]);
	});
});

/** User settings list three local Pi packages: two third-party ones and a first-party `@gyoungwe/*` one. */
function packageWorld() {
	const root = tempRoot();
	const agentDir = join(root, "agent");
	const project = join(root, "project");
	mkdirSync(project, { recursive: true });
	const pkg = (dir: string, name: string) => {
		const at = join(root, "packages", dir);
		mkdirSync(at, { recursive: true });
		writeFileSync(join(at, "package.json"), JSON.stringify({ name, pi: { extensions: ["./index.ts"] } }));
		writeFileSync(join(at, "index.ts"), "export default function () {}\n");
		return at;
	};
	const foo = pkg("foo", "pi-foo");
	const bar = pkg("bar", "pi-bar");
	const official = pkg("official", "@gyoungwe/official-thing");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [foo, bar, official] }));
	const settings = () => SettingsManager.create(project, agentDir, { projectTrusted: true });
	return { agentDir, project, foo, bar, official, settings };
}

const loadedPaths = (loader: DefaultResourceLoader) =>
	loader
		.getExtensions()
		.extensions.map((extension) => extension.path)
		.filter((path) => !path.startsWith("<inline:"));

describe("a bot child session's extensions", () => {
	it("without a list (or with an empty one) adds nothing, as before", () => {
		const { agentDir, project, settings } = packageWorld();
		const input = { cwd: project, agentDir, settings: settings(), sandboxDirectory: undefined };
		expect(childExtensionOptions({ ...input, allow: undefined })).toEqual({});
		expect(childExtensionOptions({ ...input, allow: [] })).toEqual({});
	});

	it("with a list adds exactly the listed third-party packages, never a first-party one, sandboxed only", async () => {
		const { agentDir, project, foo, settings } = packageWorld();
		const settingsManager = settings();
		const allow = ["pi-foo", "@gyoungwe/official-thing", "gone"];
		const options = childExtensionOptions({
			cwd: project,
			agentDir,
			settings: settingsManager,
			allow,
			sandboxDirectory: undefined,
		});
		expect(options.additionalExtensionPaths).toEqual([foo]);
		const loader = new DefaultResourceLoader({
			cwd: project,
			agentDir,
			settingsManager,
			noExtensions: true,
			...options,
		});
		await loader.reload();
		// Pi resolves the package's own entry; without the process sandbox it refuses to run it.
		expect(loadedPaths(loader)).toEqual([]);
		expect(loader.getExtensions().errors).toEqual([
			{ path: join(foo, "index.ts"), error: "Third-party plugins need the plugin sandbox runtime" },
		]);
	});
});

describe("the main session follows the main bot's extensions", () => {
	const mainEntry = (extensions?: string[]): BotEntry => ({
		name: "Main",
		description: "",
		tools: [],
		systemPrompt: "Lead.",
		source: "user",
		bot: {
			id: "main",
			state: "ready",
			issues: [],
			approval: "approved",
			confirmedBefore: false,
			main: true,
			overridesBuiltin: false,
			...(extensions ? { extensions } : {}),
		},
	});

	const load = async (world: ReturnType<typeof packageWorld>, allow?: readonly string[]) => {
		const settingsManager = world.settings();
		const scope = { cwd: world.project, agentDir: world.agentDir, settingsManager };
		const loader = new DefaultResourceLoader({
			...scope,
			...mainPackageOptions(scope, {}, undefined, allow),
		});
		await loader.reload();
		return loadedPaths(loader).sort();
	};

	it("without a list keeps every package extension", async () => {
		const world = packageWorld();
		const layers = await mainBotLayers({ mainBot: async () => mainEntry(), agentDir: () => world.agentDir });
		expect(layers).not.toHaveProperty("extensions");
		const all = [world.foo, world.bar, world.official].map((dir) => join(dir, "index.ts")).sort();
		expect(await load(world, layers.extensions)).toEqual(all);
	});

	it("with a list keeps the listed third-party packages and every first-party one", async () => {
		const world = packageWorld();
		const layers = await mainBotLayers({
			mainBot: async () => mainEntry(["pi-bar"]),
			agentDir: () => world.agentDir,
		});
		expect(layers.extensions).toEqual(["pi-bar"]);
		const kept = [world.bar, world.official].map((dir) => join(dir, "index.ts")).sort();
		expect(await load(world, layers.extensions)).toEqual(kept);
		expect(await load(world, [])).toEqual([join(world.official, "index.ts")]);
	});

	it("ignores a corrupt package.json instead of crashing package allowlist resolution", () => {
		const world = packageWorld();
		writeFileSync(join(world.foo, "package.json"), "{corrupt-json");
		const found = thirdPartyPackages(world.project, world.agentDir, world.settings());
		expect(found.map((pkg) => pkg.name)).toContain("pi-bar");
		expect(found.map((pkg) => pkg.source)).toContain(world.foo);
	});
});
