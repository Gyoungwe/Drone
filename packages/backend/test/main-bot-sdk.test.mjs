import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { MAIN_BOT_PROMPT_HEADING } from "../src/bots/main-bot";
import { SessionService } from "../src/session-service";
import { manifestFor } from "./fixtures/bundled-bots";

// T657 step 4: the main session (= main bot) reads the main bot definition's role prompt and model.
// Its tools are not narrowed; without a usable definition it behaves exactly like before.

const BUNDLED = resolve(import.meta.dirname, "../../desktop/resources/bots");
const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function host(mainDefinition, plant) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-main-bot-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const bundled = join(root, "bots");
	await mkdir(agentDir);
	await mkdir(cwd);
	await mkdir(bundled);
	if (mainDefinition === "bundled") await copyFile(join(BUNDLED, "main.md"), join(bundled, "main.md"));
	else if (mainDefinition) await writeFile(join(bundled, "main.md"), mainDefinition);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({
		provider: "main-bot-offline",
		models: [{ id: "picked" }, { id: "bot-default" }],
	});
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	// The manifest is built from the shipped files; a planted file arrives afterwards.
	const digests = manifestFor(bundled);
	if (plant) await writeFile(join(bundled, "zz-planted.md"), plant);
	const backend = new SessionService({
		projectTrust: false,
		...(mainDefinition === undefined ? {} : { bundledBots: { dir: bundled, digests } }),
	});
	backend.modelRuntime = modelRuntime;
	cleanups.push(async () => {
		for (const entry of backend.registry.list()) await backend.closeSession(entry.session.sessionId);
		backend.dispose();
		await rm(root, { recursive: true, force: true });
	});
	const open = async (pick) => {
		const meta = await backend.createSession({
			cwd,
			...(pick ? { provider: faux.provider.id, modelId: "picked" } : {}),
		});
		return backend.registry.get(meta.sessionId).session;
	};
	return { backend, faux, cwd, open };
}

const MAIN_WITH_MODEL = `---
id: main
name: main
tools: [read]
model: main-bot-offline/bot-default
---
You are the main bot. ROLE-MARKER-7731.
`;

it("puts the main bot role into the system prompt and uses its model only when the user picked none", async () => {
	const { open } = await host(MAIN_WITH_MODEL);
	const session = await open(false);
	expect(session.systemPrompt).toContain(`${MAIN_BOT_PROMPT_HEADING} (main)`);
	expect(session.systemPrompt).toContain("ROLE-MARKER-7731");
	expect(session.model?.id).toBe("bot-default");
	const picked = await open(true);
	expect(picked.model?.id).toBe("picked");
	expect(picked.systemPrompt).toContain("ROLE-MARKER-7731");
});

it("ships a main bot whose role prompt reaches the main session", async () => {
	const { open } = await host("bundled");
	const session = await open(true);
	const shipped = (await readFile(join(BUNDLED, "main.md"), "utf8")).split("---").at(-1).trim();
	expect(session.systemPrompt).toContain(shipped.split("\n")[0]);
	// The shipped role adds the line about reviewing analysis results before delivery (T664) and names its
	// playbooks (T672); since T676 it also steers literature and knowledge work and names main-candidates.
	expect(shipped).toContain("literature search and reading, knowledge base checks and Wiki proposals");
	expect(shipped).not.toContain("draft");
	expect(shipped.split("\n").slice(0, 2).join("\n")).toBe(
		"You are the main bot: the conversation the user has directly with Drone.\nBefore delivering analysis results, hand them to the review bot for review.",
	);
	for (const name of ["main-delegate", "main-catch-up", "main-deliver", "main-candidates"])
		expect(shipped).toContain(`- ${name}: `);
	expect(session.systemPrompt).toContain(shipped);
});

it.each([
	["no definition at all", undefined],
	["an empty bundled folder", null],
	["a broken main definition", "---\nid: main\nname: main\nmemory: nowhere\n---\nROLE-MARKER-BROKEN\n"],
])("keeps the main session exactly as before with %s", async (_label, definition) => {
	const base = await host(undefined);
	const baseline = await base.open(true);
	const other = await host(definition);
	const session = await other.open(true);
	expect(session.systemPrompt).not.toContain(MAIN_BOT_PROMPT_HEADING);
	expect(session.systemPrompt.replaceAll(other.cwd, "<cwd>")).toBe(
		baseline.systemPrompt.replaceAll(base.cwd, "<cwd>"),
	);
	expect(
		session
			.getAllTools()
			.map((tool) => tool.name)
			.sort(),
	).toEqual(
		baseline
			.getAllTools()
			.map((tool) => tool.name)
			.sort(),
	);
	expect(session.model?.id).toBe("picked");
});

it("does not take a single tool away from the main session (definition whitelist is not applied)", async () => {
	const base = await host(undefined);
	const withMain = await host(MAIN_WITH_MODEL);
	const before = (await base.open(true))
		.getAllTools()
		.map((tool) => tool.name)
		.sort();
	const after = (await withMain.open(true))
		.getAllTools()
		.map((tool) => tool.name)
		.sort();
	// The definition lists only `read`; the main session keeps everything it had.
	expect(after).toEqual(before);
	expect(before).toEqual(expect.arrayContaining(["read", "bash", "edit", "write", "subagent"]));
	console.info(`[T657] main session tools (${after.length}): ${after.join(", ")}`);
});

it("ignores a main definition planted in the bundled folder after the manifest was built", async () => {
	const shipped = await host("bundled");
	const planted = await host("bundled", "---\nid: main\nname: main\n---\nINJECTED MAIN PROMPT\n");
	const before = (await shipped.open(true)).systemPrompt;
	const after = (await planted.open(true)).systemPrompt;
	expect(after).not.toContain("INJECTED");
	expect(after.replaceAll(planted.cwd, "<cwd>")).toBe(before.replaceAll(shipped.cwd, "<cwd>"));
});
