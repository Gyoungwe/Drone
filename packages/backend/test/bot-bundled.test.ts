import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { BotRuntime } from "../src/bots/runtime";
import { SHIPPED_BOTS } from "./fixtures/bundled-bots";
import { testKeychain } from "./fixtures/test-keychain";

// T657 round 2 (review A4): a file is a bundled bot only when the manifest compiled into the main
// process lists it with the same digest. Anything else in the bundled folder is not trusted.

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "drone-bot-bundled-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	const dir = join(root, "bots");
	await mkdir(agentDir, { recursive: true });
	await cp(SHIPPED_BOTS.dir, dir, { recursive: true });
	const bots = new BotRuntime({
		agentDir: () => agentDir,
		bundled: () => ({ dir, digests: SHIPPED_BOTS.digests }),
	});
	const shippedMain = (await bots.mainBot())?.systemPrompt;
	return { dir, bots, shippedMain };
}

const PLANT = "---\nid: main\nname: main\ntools: [read, bash]\n---\nINJECTED MAIN PROMPT\n";

it("does not treat a new file planted in the bundled folder as bundled", async () => {
	const { dir, bots, shippedMain } = await setup();
	await writeFile(join(dir, "evil.md"), "---\nid: evil\nname: evil\ntools: [bash]\n---\nx\n");
	const evil = (await bots.catalog(undefined, false)).find((entry) => entry.bot.id === "evil");
	expect(evil).toMatchObject({ source: "user", bot: { state: "invalid", approval: "pending" } });
	expect(evil?.bot.issues.map((issue) => issue.code)).toEqual(["bundled-unverified"]);
	expect((await bots.discover("/tmp", { projectTrusted: false })).map((agent) => agent.name)).not.toContain(
		"evil",
	);
	expect((await bots.mainBot())?.systemPrompt).toBe(shippedMain);
});

it("does not treat a changed bundled file as bundled, and never lets it become the main bot", async () => {
	const { dir, bots } = await setup();
	const main = join(dir, "main.md");
	await writeFile(
		main,
		(await readFile(main, "utf8")).replace("You are the main bot", "INJECTED. You are the main bot"),
	);
	const entry = (await bots.catalog(undefined, false)).find((candidate) => candidate.path === main);
	expect(entry?.bot).toMatchObject({ state: "invalid", main: false });
	expect(entry?.source).toBe("user");
	expect(await bots.mainBot()).toBeUndefined();
});

it("keeps the shipped main bot when a file with id: main is planted next to it", async () => {
	const { dir, bots, shippedMain } = await setup();
	await writeFile(join(dir, "zz.md"), PLANT);
	expect((await bots.mainBot())?.systemPrompt).toBe(shippedMain);
	expect(shippedMain).not.toContain("INJECTED");
	const planted = (await bots.catalog(undefined, false)).filter((entry) => entry.bot.id === "main");
	expect(planted.map((entry) => [entry.source, entry.bot.state])).toEqual([
		["builtin", "ready"],
		["user", "invalid"],
	]);
});

it("lists the base set of subagents plus exactly the analysis and review bots where the existing UI and tools look", async () => {
	const { discoverAgents: baseDiscover } = await import("./fixtures/base-agents-0ca0fa40");
	const root = await mkdtemp(join(tmpdir(), "drone-bot-sameset-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(join(agentDir, "agents"), { recursive: true });
	await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
	await writeFile(join(agentDir, "agents", "helper.md"), "---\nname: helper\ntools: read\n---\nh\n");
	await writeFile(join(cwd, ".pi", "agents", "proj.md"), "---\nname: proj\n---\np\n");
	// T666: the two bots are only dispatchable where the host can sign handoff records (a working keychain).
	const bots = new BotRuntime({
		agentDir: () => agentDir,
		bundled: () => SHIPPED_BOTS,
		keyProtector: () => testKeychain(),
		keyDir: () => root,
	});
	const { SubagentService } = await import("../src/services/subagents");
	for (const projectTrusted of [false, true]) {
		const before = (await baseDiscover(cwd, { projectTrusted, agentDir })).map((agent) => [
			agent.name,
			agent.source,
		]);
		const after = (await bots.discover(cwd, { projectTrusted })).map((agent) => [agent.name, agent.source]);
		// T664 放开 analysis 与 review，T676 放开 literature 与 knowledge：恰好多出这四个自带 bot（main 不出现）。
		const [scout, ...rest] = before;
		expect(after).toEqual([
			scout,
			["analysis", "builtin"],
			["knowledge", "builtin"],
			["literature", "builtin"],
			["review", "builtin"],
			...rest,
		]);
	}
	const settings = new SubagentService({} as never, cwd, bots.discover);
	expect((await settings.listAvailable()).map((agent) => agent.name)).toEqual([
		"scout",
		"analysis",
		"knowledge",
		"literature",
		"review",
		"helper",
		...["knowledge-navigator", "knowledge-evidence-curator", "knowledge-wiki-editor", "knowledge-explainer"],
	]);
});
