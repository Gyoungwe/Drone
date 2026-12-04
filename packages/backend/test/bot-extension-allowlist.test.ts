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
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseBotFile } from "../src/bots/definition";
import { serializeDefinition } from "../src/bots/definition-file";
import { mainBotLayers } from "../src/bots/main-bot";
import { BotRuntime } from "../src/bots/runtime";
import { BotService } from "../src/services/bots";
import { bundledWinsOptions, thirdPartyPackages } from "../src/session-engine/package-allowlist";
import { DefaultResourceLoader, SettingsManager } from "../src/session-engine/sdk";
import { childExtensionOptions } from "../src/tools/subagent/child-extensions";

// Bot definition field `extensions:` (third-party Pi packages): parsing, saving, and which
// package extensions a child / main session actually gets.

const roots: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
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
	const pkg = (dir: string, name: string, readonly = false) => {
		const at = join(root, "packages", dir);
		mkdirSync(at, { recursive: true });
		const entries = readonly ? ["./index.ts", "./index.readonly.ts"] : ["./index.ts"];
		writeFileSync(join(at, "package.json"), JSON.stringify({ name, pi: { extensions: entries } }));
		for (const entry of entries) writeFileSync(join(at, entry), "export default function () {}\n");
		return at;
	};
	const foo = pkg("foo", "pi-foo", true);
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
	it("without a list (or with an empty one) and nothing bundled adds nothing", () => {
		const { agentDir, project, settings } = packageWorld();
		const input = { cwd: project, agentDir, settings: settings(), bundled: [] };
		expect(childExtensionOptions({ ...input, allow: undefined })).toEqual({});
		expect(childExtensionOptions({ ...input, allow: [] })).toEqual({});
	});

	it("loads only the read-only entries of listed third-party packages, natively", async () => {
		const { agentDir, project, foo, settings } = packageWorld();
		const settingsManager = settings();
		const allow = ["pi-foo", "pi-bar", "@gyoungwe/official-thing", "gone"];
		const options = childExtensionOptions({
			cwd: project,
			agentDir,
			settings: settingsManager,
			allow,
			bundled: [],
		});
		// pi-bar has no read-only entry and stays out; first-party packages are never listed.
		expect(options.additionalExtensionPaths).toEqual([join(foo, "index.readonly.ts")]);
		const loader = new DefaultResourceLoader({
			cwd: project,
			agentDir,
			settingsManager,
			noExtensions: true,
			...options,
		});
		await loader.reload();
		expect(loadedPaths(loader)).toEqual([join(foo, "index.readonly.ts")]);
		expect(loader.getExtensions().errors).toEqual([]);
	});

	it("loads the read-only entries of the bundled extensions", () => {
		const { agentDir, project, settings } = packageWorld();
		const bundled = [
			{
				name: "@gyoungwe/pi-core" as const,
				key: "pi-core",
				version: "1.0.0",
				root: "/b/pi-core",
				entries: ["/b/pi-core/dist/index.mjs", "/b/pi-core/dist/index.readonly.mjs"],
				skills: [],
			},
		];
		const options = childExtensionOptions({
			cwd: project,
			agentDir,
			settings: settings(),
			allow: undefined,
			bundled,
		});
		expect(options.additionalExtensionPaths).toEqual(["/b/pi-core/dist/index.readonly.mjs"]);
	});
});

describe("the main session loads like plain Pi, except user copies of host packages (T762)", () => {
	const load = async (world: ReturnType<typeof packageWorld>, bundledSkills: string[] = []) => {
		const settingsManager = world.settings();
		const scope = { cwd: world.project, agentDir: world.agentDir, settingsManager };
		const loader = new DefaultResourceLoader({
			...scope,
			additionalSkillPaths: bundledSkills,
			...bundledWinsOptions(scope, { skillDirs: bundledSkills, roots: [] }, {}),
		});
		await loader.reload();
		return loader;
	};

	it("keeps third-party packages and extensions/*.ts; skips the @gyoungwe copy without running it", async () => {
		const world = packageWorld();
		mkdirSync(join(world.agentDir, "extensions"), { recursive: true });
		writeFileSync(join(world.agentDir, "extensions", "x.ts"), "export default function () {}\n");
		writeFileSync(join(world.official, "index.ts"), "throw new Error('old host package ran');\n");
		const loader = await load(world);
		expect(loader.getExtensions().errors).toEqual([]);
		expect(loadedPaths(loader).sort()).toEqual(
			[
				join(world.agentDir, "extensions", "x.ts"),
				join(world.foo, "index.readonly.ts"),
				join(world.foo, "index.ts"),
				join(world.bar, "index.ts"),
			].sort(),
		);
	});

	it("drops the copy's skills and restores the bundled skill it pushed out by name", async () => {
		const world = packageWorld();
		const skill = (dir: string, body: string) => {
			mkdirSync(join(dir, "research-vault"), { recursive: true });
			writeFileSync(
				join(dir, "research-vault", "SKILL.md"),
				`---\nname: research-vault\ndescription: ${body}\n---\n\n${body}`,
			);
		};
		skill(join(world.official, "skills"), "old copy");
		writeFileSync(
			join(world.official, "package.json"),
			JSON.stringify({
				name: "@gyoungwe/official-thing",
				pi: { extensions: ["./index.ts"], skills: ["./skills"] },
			}),
		);
		vi.stubEnv("HOME", world.project);
		const bundled = join(world.agentDir, "..", "bundled-skills");
		skill(bundled, "bundled");
		const loader = await load(world, [bundled]);
		const skills = loader.getSkills();
		expect(skills.skills.map((s) => [s.name, s.description])).toEqual([["research-vault", "bundled"]]);
		expect(skills.diagnostics.filter((d) => d.collision)).toEqual([]);
	});

	it("the main bot definition no longer gates the main session's extensions or skills", async () => {
		const layers = await mainBotLayers({ mainBot: async () => undefined, agentDir: () => undefined });
		expect(Object.keys(layers).sort()).toEqual(["appendSystemPrompt", "skillPaths"]);
	});

	it("ignores a corrupt package.json instead of crashing package resolution", () => {
		const world = packageWorld();
		writeFileSync(join(world.foo, "package.json"), "{corrupt-json");
		const found = thirdPartyPackages(world.project, world.agentDir, world.settings());
		expect(found.map((pkg) => pkg.name)).toContain("pi-bar");
		expect(found.map((pkg) => pkg.source)).toContain(world.foo);
	});
});

describe("bundled wins over auto-discovered copies (BATCH1 review)", () => {
	it("skips a host package copy dropped into the auto-discovered extensions/ folder", async () => {
		const world = packageWorld();
		const copy = join(world.agentDir, "extensions", "official");
		mkdirSync(copy, { recursive: true });
		writeFileSync(
			join(copy, "package.json"),
			JSON.stringify({ name: "@Gyoungwe/official-thing", pi: { extensions: ["./index.ts"] } }),
		);
		writeFileSync(join(copy, "index.ts"), "throw new Error('old host package ran');\n");
		writeFileSync(join(world.official, "index.ts"), "throw new Error('old host package ran');\n");
		const settingsManager = world.settings();
		const scope = { cwd: world.project, agentDir: world.agentDir, settingsManager };
		const loader = new DefaultResourceLoader({
			...scope,
			...bundledWinsOptions(scope, { skillDirs: [], roots: [] }, {}),
		});
		await loader.reload();
		expect(loader.getExtensions().errors).toEqual([]);
		expect(loadedPaths(loader).filter((path) => path.startsWith(copy))).toEqual([]);
	});
});

describe("bundled wins over host copies reached through symlinks, the folder itself, or nesting (BATCH1 re-review)", () => {
	const hostPackage = (at: string, name: string, entry = "index.ts") => {
		mkdirSync(at, { recursive: true });
		writeFileSync(join(at, "package.json"), JSON.stringify({ name, pi: { extensions: [`./${entry}`] } }));
		writeFileSync(join(at, entry), `throw new Error('host copy ran: ${name}');\n`);
		return join(at, entry);
	};
	const load = async (world: ReturnType<typeof packageWorld>) => {
		const settingsManager = world.settings();
		const scope = { cwd: world.project, agentDir: world.agentDir, settingsManager };
		const loader = new DefaultResourceLoader({
			...scope,
			...bundledWinsOptions(scope, { skillDirs: [], roots: [] }, {}),
		});
		await loader.reload();
		return loader;
	};
	const discovered = (world: ReturnType<typeof packageWorld>, loader: DefaultResourceLoader) =>
		loadedPaths(loader).filter(
			(path) =>
				path.startsWith(join(world.agentDir, "extensions")) ||
				path.startsWith(join(world.project, ".pi", "extensions")),
		);

	it("skips a symlinked single file, the extensions/ folder as a package, and a host package nested in a wrapper", async () => {
		const world = packageWorld();
		const user = join(world.agentDir, "extensions");
		const projectExt = join(world.project, ".pi", "extensions");
		mkdirSync(projectExt, { recursive: true });
		const linked = hostPackage(join(world.agentDir, "..", "host-src"), "@GyoungWe/pi-core");
		symlinkSync(linked, join(projectExt, "pi-core.ts"));
		hostPackage(user, "@gyoungwe/whole-folder", "main.ts");
		writeFileSync(join(user, "README.md"), "");
		const wrapper = join(world.project, ".pi", "extensions", "wrapper");
		mkdirSync(wrapper, { recursive: true });
		writeFileSync(
			join(wrapper, "package.json"),
			JSON.stringify({ name: "wrapper", pi: { extensions: ["./vendor/host/index.ts"] } }),
		);
		hostPackage(join(wrapper, "vendor", "host"), "@gyoungwe/nested");
		writeFileSync(join(world.official, "index.ts"), "throw new Error('old host package ran');\n");
		const loader = await load(world);
		expect(loader.getExtensions().errors).toEqual([]);
		expect(discovered(world, loader)).toEqual([]);
	});

	it("still loads third-party single files, even in a project whose own package.json is a host name", async () => {
		const world = packageWorld();
		writeFileSync(join(world.project, "package.json"), JSON.stringify({ name: "@gyoungwe/drone" }));
		const projectExt = join(world.project, ".pi", "extensions");
		mkdirSync(projectExt, { recursive: true });
		writeFileSync(join(projectExt, "mine.ts"), "export default function () {}\n");
		const outside = join(world.agentDir, "..", "loose");
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "tool.ts"), "export default function () {}\n");
		mkdirSync(join(world.agentDir, "extensions"), { recursive: true });
		symlinkSync(join(outside, "tool.ts"), join(world.agentDir, "extensions", "tool.ts"));
		const loader = await load(world);
		expect(loader.getExtensions().errors).toEqual([]);
		expect(discovered(world, loader).sort()).toEqual(
			[join(projectExt, "mine.ts"), join(world.agentDir, "extensions", "tool.ts")].sort(),
		);
	});
});
