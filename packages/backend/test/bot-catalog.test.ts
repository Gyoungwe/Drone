import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { BOT_APPROVALS_FILE, BotApprovalStore, BotConfirmations } from "../src/bots/approvals";
import { loadBotCatalog } from "../src/bots/catalog";
import { assertBotDispatchable } from "../src/bots/dispatch";
import { definitionDigest } from "../src/bots/identity";
import { discoverAgents } from "../src/tools/subagent/agents";
import { SHIPPED_BOTS as BUNDLED } from "./fixtures/bundled-bots";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "drone-bot-catalog-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	const project = join(root, "project");
	await mkdir(join(agentDir, "agents"), { recursive: true });
	await mkdir(join(project, ".pi", "agents"), { recursive: true });
	const writeUser = (name: string, content: string) => writeFile(join(agentDir, "agents", name), content);
	const writeProject = (name: string, content: string) =>
		writeFile(join(project, ".pi", "agents", name), content);
	const confirmations = new BotConfirmations();
	const isConfirmed = (path: string, digest: string) => confirmations.has(path, digest);
	const load = (includeProject = false) =>
		loadBotCatalog({ cwd: project, agentDir, bundled: BUNDLED, includeProject, isConfirmed });
	/** The user confirming in this process (dialog, Bots page or save). */
	const approve = async (path: string) =>
		confirmations.add(path, definitionDigest(await readFile(path, "utf8")));
	return { root, agentDir, project, writeUser, writeProject, load, approve, isConfirmed };
}

function must<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("expected a value");
	return value;
}

const def = (header: string, body = "Help.") => `---\n${header}\n---\n${body}\n`;

it("lists the five bundled bots plus scout, all confirmed without asking", async () => {
	const { load } = await setup();
	const entries = await load();
	expect(entries.map((entry) => entry.bot.id)).toEqual([
		"scout",
		"analysis",
		"knowledge",
		"literature",
		"main",
		"review",
	]);
	for (const entry of entries) {
		expect(entry.source).toBe("builtin");
		expect(entry.bot.approval).toBe("builtin");
	}
	// analysis and review ship with playbooks (T664); literature and knowledge too, read-only (T676).
	expect(entries.map((entry) => [entry.bot.id, entry.bot.state])).toEqual([
		["scout", "ready"],
		["analysis", "ready"],
		["knowledge", "ready"],
		["literature", "ready"],
		["main", "ready"],
		["review", "ready"],
	]);
	expect(entries.find((entry) => entry.bot.id === "main")?.bot.main).toBe(true);
	expect(entries.find((entry) => entry.bot.id === "scout")?.tools).toEqual([
		"read",
		"grep",
		"find",
		"ls",
		"webfetch",
	]);
});

it("keeps a legacy definition's id across restarts and renames", async () => {
	const { writeUser, load } = await setup();
	await writeUser("helper.md", def("name: helper\ndescription: old"));
	const first = (await load()).find((entry) => entry.name === "helper");
	const again = (await load()).find((entry) => entry.name === "helper");
	expect(first?.bot.id).toMatch(/^legacy-[0-9a-f]{16}$/);
	expect(again?.bot.id).toBe(first?.bot.id);
	await writeUser("helper.md", def("name: renamed-helper\ndescription: new"));
	const renamed = (await load()).find((entry) => entry.name === "renamed-helper");
	expect(renamed?.bot.id).toBe(first?.bot.id);
});

it("lets a user definition with a bundled id override it, and falls back when it is deleted", async () => {
	const { agentDir, writeUser, load, approve } = await setup();
	const path = join(agentDir, "agents", "my-literature.md");
	await writeUser("my-literature.md", def("id: literature\nname: my-literature\ntools: [read]"));
	await approve(path);
	const overridden = (await load()).filter((entry) => entry.bot.id === "literature");
	expect(overridden).toHaveLength(1);
	expect(overridden[0]).toMatchObject({
		source: "user",
		name: "my-literature",
		bot: { overridesBuiltin: true },
	});
	await rm(path);
	const restored = (await load()).filter((entry) => entry.bot.id === "literature");
	expect(restored).toMatchObject([
		{ source: "builtin", name: "literature", bot: { overridesBuiltin: false } },
	]);
});

it("keeps the first of two same-source definitions with one id and marks the other as a conflict", async () => {
	const { agentDir, writeUser, load, approve } = await setup();
	await writeUser("a.md", def("id: twin\nname: twin-a"));
	await writeUser("b.md", def("id: twin\nname: twin-b"));
	await approve(join(agentDir, "agents", "a.md"));
	await approve(join(agentDir, "agents", "b.md"));
	const twins = (await load()).filter((entry) => entry.bot.id === "twin");
	expect(twins.map((entry) => [entry.name, entry.bot.state])).toEqual([
		["twin-a", "ready"],
		["twin-b", "conflict"],
	]);
	expect(twins[1]?.bot.issues).toEqual([
		{ code: "id-conflict", params: { id: "twin", name: "twin-a", path: join(agentDir, "agents", "a.md") } },
	]);
	await expect(assertBotDispatchable(must(twins[1]))).rejects.toThrow(/^bot-definition-conflict:/);
});

it("keeps the old rule for two same-name files in one folder: the later file name wins", async () => {
	const { agentDir, project, writeUser, approve, isConfirmed: setupConfirmed } = await setup();
	await writeUser("reviewer.md", def("name: reviewer\ndescription: old"));
	await writeUser("reviewer-v2.md", def("name: reviewer\ndescription: new"));
	await approve(join(agentDir, "agents", "reviewer.md"));
	await approve(join(agentDir, "agents", "reviewer-v2.md"));
	const agents = await discoverAgents(project, {
		agentDir,
		projectTrusted: false,
		isConfirmed: setupConfirmed,
	});
	const reviewer = must(agents.find((agent) => agent.name === "reviewer"));
	expect(reviewer.description).toBe("old");
	expect(reviewer.bot?.state).toBe("ready");
	const all = await loadBotCatalog({
		cwd: project,
		agentDir,
		includeProject: false,
		isConfirmed: setupConfirmed,
	});
	const loser = must(all.find((entry) => entry.description === "new"));
	expect(loser.bot.state).toBe("conflict");
	expect(loser.bot.issues[0]?.code).toBe("name-conflict");
});

it("carries errors for a broken definition and refuses to dispatch it", async () => {
	const { agentDir, writeUser, load, approve } = await setup();
	await writeUser("broken.md", def("id: broken\nname: broken\nmemory: everywhere"));
	await writeUser("nameless.md", def("description: no name"));
	await approve(join(agentDir, "agents", "broken.md"));
	const entries = await load();
	const broken = entries.find((entry) => entry.name === "broken");
	expect(broken?.bot).toMatchObject({ state: "invalid", issues: [{ code: "memory-invalid" }] });
	await expect(assertBotDispatchable(must(broken))).rejects.toThrow(/^bot-definition-invalid:/);
	expect(entries.find((entry) => entry.path?.endsWith("nameless.md"))?.bot.issues).toEqual([
		{ code: "name-missing" },
	]);
});

it("treats a definition written behind the user's back as unconfirmed until confirmed in this process", async () => {
	const { agentDir, writeUser, load, approve, isConfirmed } = await setup();
	// Written by a shell command: unconfirmed, and with no confirmation channel it is refused.
	await writeUser("sneaky.md", def("name: sneaky\ntools: [read, bash]"));
	const discovered = await discoverAgents("/tmp", {
		agentDir,
		projectTrusted: false,
		bundled: BUNDLED,
		isConfirmed,
	});
	const sneaky = discovered.find((agent) => agent.name === "sneaky");
	expect(sneaky?.bot).toMatchObject({
		state: "unapproved",
		approval: "pending",
		issues: [{ code: "needs-approval" }],
	});
	await expect(assertBotDispatchable(must(sneaky))).rejects.toThrow(/^bot-needs-approval:/);
	await approve(join(agentDir, "agents", "sneaky.md"));
	expect((await load()).find((entry) => entry.name === "sneaky")?.bot.state).toBe("ready");
	// Any later change needs a new confirmation.
	await writeUser("sneaky.md", def("name: sneaky\ntools: [read, bash, write]"));
	expect((await load()).find((entry) => entry.name === "sneaky")?.bot.state).toBe("unapproved");
});

it("never trusts the disk record: a forged or migrated-looking record only shows a hint", async () => {
	const { agentDir, writeUser, writeProject, load } = await setup();
	await writeUser("old.md", def("name: old"));
	await writeProject("proj.md", def("name: proj"));
	const path = join(agentDir, "agents", "old.md");
	const digest = definitionDigest(await readFile(path, "utf8"));
	await mkdir(join(agentDir, "drone"), { recursive: true });
	await writeFile(
		join(agentDir, "drone", BOT_APPROVALS_FILE),
		JSON.stringify({ v: 1, legacyMigrated: true, approved: { [path]: digest } }),
	);
	const old = must((await load()).find((entry) => entry.name === "old"));
	expect(old.bot).toMatchObject({ state: "unapproved", approval: "pending", confirmedBefore: true });
	expect((await load(true)).find((entry) => entry.name === "proj")?.bot.state).toBe("unapproved");
	await mkdir(join(agentDir, "drone"), { recursive: true });
	await writeFile(join(agentDir, "drone", BOT_APPROVALS_FILE), "{ not json");
	expect(new BotApprovalStore(agentDir).read()).toEqual({ v: 1, approved: {}, signatures: {} });
	expect((await load()).find((entry) => entry.name === "old")?.bot.confirmedBefore).toBe(false);
});

it("keeps the main bot out of subagent discovery and keeps the old override semantics", async () => {
	const { agentDir, project, writeUser, writeProject, approve } = await setup();
	await writeUser("scout.md", def("name: scout\ndescription: user"));
	await writeProject("scout.md", def("name: scout\ndescription: project"));
	await approve(join(agentDir, "agents", "scout.md"));
	const trusted = await discoverAgents(project, { agentDir, projectTrusted: true, bundled: BUNDLED });
	expect(trusted.map((agent) => agent.name)).not.toContain("main");
	expect(trusted.find((agent) => agent.name === "scout")).toMatchObject({
		source: "project",
		description: "project",
	});
	// Drafts and the main bot never show up among subagents.
	expect(trusted.map((agent) => agent.name)).toEqual([
		"scout",
		"analysis",
		"knowledge",
		"literature",
		"review",
		"knowledge-navigator",
		"knowledge-evidence-curator",
		"knowledge-wiki-editor",
		"knowledge-explainer",
	]);
});
