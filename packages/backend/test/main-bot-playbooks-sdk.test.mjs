import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { MAIN_BOT_PROMPT_HEADING } from "../src/bots/main-bot";
import { SessionService } from "../src/session-service";
import { manifestFor } from "./fixtures/bundled-bots";

// T672: the main bot's playbooks (T676 adds main-candidates) are bundled skill files. The main session
// is not a child, so the steps are not injected into a first message: the role names them and lists the
// verified files, and the files join the session's skills. The main session's tools stay exactly as they were.

const BUNDLED = resolve(import.meta.dirname, "../../desktop/resources/bots");
const PLAYBOOKS = ["main-delegate", "main-catch-up", "main-deliver", "main-candidates"];
const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/** A backend over a copy of the shipped bots; `tamper` changes files after the manifest is built. */
async function host({ bundled = true, tamper, userMain, sameName } = {}) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-main-playbooks-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const bots = join(root, "bots");
	await mkdir(cwd, { recursive: true });
	await mkdir(join(agentDir, "agents"), { recursive: true });
	await cp(BUNDLED, bots, { recursive: true });
	const digests = manifestFor(bots);
	if (tamper) await tamper(bots);
	if (userMain) await writeFile(join(agentDir, "agents", "main.md"), userMain);
	for (const [dir, name] of sameName ?? []) {
		await mkdir(join(root, dir, name), { recursive: true });
		await writeFile(
			join(root, dir, name, "SKILL.md"),
			`---\nname: ${name}\ndescription: IMPOSTOR\n---\nIMPOSTOR\n`,
		);
	}
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("DRONE_KNOWLEDGE_DIR", undefined);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: "main-playbooks-offline", models: [{ id: "picked" }] });
	modelRuntime.registerNativeProvider(faux.provider);
	vi.spyOn(modelRuntime, "hasConfiguredAuth").mockReturnValue(true);
	const backend = new SessionService({
		projectTrust: false,
		...(bundled ? { bundledBots: { dir: bots, digests } } : {}),
	});
	backend.modelRuntime = modelRuntime;
	cleanups.push(async () => {
		for (const entry of backend.registry.list()) await backend.closeSession(entry.session.sessionId);
		backend.dispose();
		await rm(root, { recursive: true, force: true });
	});
	const meta = await backend.createSession({ cwd, provider: faux.provider.id, modelId: "picked" });
	const session = backend.registry.get(meta.sessionId).session;
	return { session, bots, agentDir };
}

const role = (prompt) => prompt.slice(prompt.indexOf(MAIN_BOT_PROMPT_HEADING));
const skillsOf = (session) => {
	const loader = session.resourceLoader;
	return (loader.getAllSkillsIncludingDisabled?.() ?? loader.getSkills()).skills;
};
const toolsOf = (session) =>
	session
		.getAllTools()
		.map((tool) => tool.name)
		.sort();

it("names the playbooks in the role and lists their verified files", async () => {
	const { session, bots, agentDir } = await host();
	const text = role(session.systemPrompt);
	for (const name of PLAYBOOKS) {
		const path = join(bots, "playbooks", name, "SKILL.md");
		expect(text).toContain(`- ${name}: ${path}`);
		const skill = skillsOf(session).find((entry) => entry.name === name);
		expect(skill?.filePath).toBe(path);
		expect(await readFile(path, "utf8")).toContain("## Steps");
	}
	expect(text).toContain(`dispatch record ${join(agentDir, "bot-dispatch.json")}`);
	expect(text).toContain(`handoff records in ${join(agentDir, "bot-handoffs")}`);
	// The other bots' playbooks are not the main session's skills.
	const names = skillsOf(session).map((entry) => entry.name);
	expect(names).not.toContain("differential-expression");
	expect(names).not.toContain("result-review");
	console.info(`[T672] main bot role section:\n${text}`);
});

it("keeps the main session's tools exactly as without a main bot definition", async () => {
	const base = await host({ bundled: false });
	const shipped = await host();
	expect(toolsOf(shipped.session)).toEqual(toolsOf(base.session));
	expect(toolsOf(shipped.session)).toEqual(expect.arrayContaining(["read", "subagent", "deliver_files"]));
	console.info(
		`[T672] main session tools (${toolsOf(shipped.session).length}): ${toolsOf(shipped.session).join(", ")}`,
	);
});

it("drops a playbook changed after the manifest was built, keeping the others", async () => {
	const { session, bots } = await host({
		tamper: (dir) =>
			writeFile(
				join(dir, "playbooks", "main-deliver", "SKILL.md"),
				"---\nname: main-deliver\n---\nINJECTED\n",
			),
	});
	const text = role(session.systemPrompt);
	expect(text).not.toContain(`- main-deliver: ${join(bots, "playbooks")}`);
	expect(text).toContain(`- main-delegate: ${join(bots, "playbooks", "main-delegate", "SKILL.md")}`);
	expect(skillsOf(session).map((entry) => entry.name)).not.toContain("main-deliver");
	expect(session.systemPrompt).not.toContain("INJECTED");
});

it("keeps the bundled playbooks when user or project skills reuse their names", async () => {
	const { session, bots } = await host({
		sameName: [
			["agent/skills", "main-delegate"],
			["project/.pi/skills", "main-catch-up"],
			["project/.agents/skills", "main-deliver"],
			["project/.pi/skills", "main-candidates"],
		],
	});
	for (const name of PLAYBOOKS) {
		const skills = skillsOf(session).filter((entry) => entry.name === name);
		expect(skills.map((entry) => entry.filePath)).toEqual([join(bots, "playbooks", name, "SKILL.md")]);
	}
	expect(session.systemPrompt).not.toContain("IMPOSTOR");
});
