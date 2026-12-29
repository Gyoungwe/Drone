import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { desktopLoaderOptions } from "./trust-loader";

const integration = {
	appendSystemPrompt: ["desktop"],
	additionalSkillPaths: [],
};
/** The temp project of the running test. */
const temp: { cwd?: string } = {};
afterEach(() => {
	if (temp.cwd) rmSync(temp.cwd, { recursive: true, force: true });
	delete temp.cwd;
});
const project = () => {
	temp.cwd = mkdtempSync(join(tmpdir(), "drone-trust-memory-"));
	return temp.cwd;
};
const prompt = (dir: string) =>
	(desktopLoaderOptions(integration, dir) as { appendSystemPrompt: string[] }).appendSystemPrompt;

describe("trust loader project memory", () => {
	it("adds nothing for a project without memory", () => {
		const cwd = project();
		expect(prompt(cwd)).toEqual(["desktop"]);
	});

	it("never injects the old host memory index, with or without a core plugin (T756)", () => {
		const cwd = project();
		mkdirSync(join(cwd, ".pi", "memory"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "memory", "MEMORY.md"), "Cluster");
		expect(prompt(cwd)).toEqual(["desktop"]);
	});

	it("leaves the file-memory index to a bundled pi-core (its read-only entry injects its own)", () => {
		const cwd = project();
		mkdirSync(join(cwd, ".pi", "memory"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "memory", "MEMORY.md"), "Cluster");
		const core = {
			name: "@gyoungwe/pi-core" as const,
			key: "pi-core",
			version: "1.0.0",
			root: "/bundled/pi-core",
			entries: ["/bundled/pi-core/dist/index.mjs", "/bundled/pi-core/dist/index.readonly.mjs"],
			skills: [],
		};
		const loaded = desktopLoaderOptions(integration, cwd, [core]) as { appendSystemPrompt: string[] };
		expect(loaded.appendSystemPrompt).toEqual(["desktop"]);
	});
});

describe("trust loader bundled extensions", () => {
	type Loaded = { additionalExtensionPaths?: string[]; additionalSkillPaths?: string[] };
	const pkg = {
		name: "@gyoungwe/pi-knowledge" as const,
		key: "pi-knowledge",
		version: "1.0.0",
		root: "/bundled/pi-knowledge",
		entries: ["/bundled/pi-knowledge/dist/index.mjs", "/bundled/pi-knowledge/dist/index.readonly.mjs"],
		skills: ["/bundled/pi-knowledge/skills"],
	};

	it("loads every entry of a bundled package after the configured ones, with its skills", () => {
		const cwd = project();
		const research = join(cwd, "research.mjs");
		writeFileSync(research, "export default () => {};\n");
		const loaded = desktopLoaderOptions({ ...integration, additionalExtensionPaths: [research] }, cwd, [
			pkg,
		]) as Loaded;
		expect(loaded.additionalExtensionPaths).toEqual([research, ...pkg.entries]);
		expect(loaded.additionalSkillPaths).toEqual([...integration.additionalSkillPaths, ...pkg.skills]);
	});

	it("adds nothing when no package is bundled", () => {
		expect((desktopLoaderOptions(integration, project(), []) as Loaded).additionalExtensionPaths).toEqual([]);
	});

	it("loads complementary drone-harness entries with zero conflicts when options.loadHarness is true", async () => {
		const cwd = project();
		const agentDir = join(cwd, ".agent-home");
		mkdirSync(agentDir, { recursive: true });
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const { ProjectResourceLoader } = await import("./trust-loader");
			const loader = new ProjectResourceLoader({
				trustStore: Object.assign(Object.create(null), { get: () => true }),
				ask: async () => undefined,
				canAsk: () => false,
				buildExtensions: () => [],
				projectTrust: false,
			});
			const { resourceLoader } = await loader.load(cwd, { loadHarness: true, askTrust: false });
			const extResult = resourceLoader.getExtensions();
			expect(extResult.errors).toEqual([]);
			const toolNames = extResult.extensions.flatMap((e) => [...e.tools.keys()]);
			expect(toolNames.filter((n) => n === "slide_inspect")).toHaveLength(1);
			expect(toolNames.filter((n) => n === "slide_edit")).toHaveLength(1);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		}
	});
});
