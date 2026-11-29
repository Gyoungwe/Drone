import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SessionService } from "../src/session-service";

afterEach(() => vi.unstubAllEnvs());

it("global extension setup commands fold aliases under one visible owner in an unrelated project", async () => {
	vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
	const root = await mkdtemp(join(tmpdir(), "drone-global-setup-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const skillDir = join(root, "skills", "research-vault");
	const extPath = join(root, "synthetic-workbench.mjs");
	await Promise.all([
		mkdir(cwd, { recursive: true }),
		mkdir(agentDir, { recursive: true }),
		mkdir(skillDir, { recursive: true }),
	]);
	const skillPath = join(skillDir, "SKILL.md");
	await writeFile(
		skillPath,
		"---\nname: research-vault\ndescription: Synthetic vault setup skill\n---\n\n# Synthetic Vault\n",
		"utf8",
	);
	await writeFile(
		extPath,
		`export default function (pi) {
	const menu = (role) => ({ version: 1, canonical: "obsidian-setup", skill: "research-vault", role });
	pi.registerCommand("obsidian-setup", { description: "Setup research-vault", droneMenu: menu("primary"), handler: async () => {} });
	pi.registerCommand("setup", { description: "Alias for research-vault", droneMenu: menu("alias"), handler: async () => {} });
	pi.registerCommand("research-setup", { description: "Alias for research-vault", droneMenu: menu("alias"), handler: async () => {} });
}
`,
		"utf8",
	);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	const backend = new SessionService({
		projectTrust: false,
		desktopIntegration: {
			appendSystemPrompt: [],
			additionalSkillPaths: [skillPath],
			additionalExtensionPaths: [extPath],
		},
	});
	try {
		await backend.init();
		const commands = await backend.listSlashCommandsForCwd(cwd);
		const setup = commands.filter(
			(command) =>
				command.name === "obsidian-setup" || command.name === "setup" || command.name === "research-setup",
		);
		expect(setup.map((command) => command.name).sort()).toEqual(["obsidian-setup"]);
		expect(setup[0]?.aliases).toEqual(["setup", "research-setup"]);
		expect(setup[0]?.ownerSkill).toBe("research-vault");
		expect(setup.every((command) => command.source === "extension" && command.supported)).toBe(true);
		expect(setup.every((command) => command.description.includes("research-vault"))).toBe(true);
		expect(commands.filter((command) => command.name === "skill:research-vault")).toHaveLength(1);
	} finally {
		backend.dispose();
		await rm(root, { recursive: true, force: true });
	}
});
