import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { MAIN_BOT_PROMPT_HEADING } from "../src/bots/main-bot";
import { playbookSteps } from "../src/handoffs/playbooks";
import { BRIEF, botModeHost, call, say, text, users } from "./fixtures/bot-mode-host.mjs";

// T673 scenario 5 (rule 5: bots differ only by tools and playbooks; playbook steps are copied, not
// improvised). The analysis bot's "differential-expression" and the review bot's "result-review" steps
// appear word for word in their first messages. The main bot's three playbooks are listed in its role,
// can be read by the main session, and are not replaced by same-named user or project skills.

const hosts = [];
afterEach(async () => {
	for (const host of hosts.splice(0)) await host.dispose();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const MAIN_PLAYBOOKS = ["main-delegate", "main-catch-up", "main-deliver"];
const IMPOSTORS = [
	["agent/skills", "main-delegate"],
	["project/.pi/skills", "main-catch-up"],
	["project/.agents/skills", "main-deliver"],
];

/** Same-named skills planted in the user's and the project's skill folders before the session opens. */
async function plantImpostors(_bots, root) {
	for (const [dir, name] of IMPOSTORS) {
		await mkdir(join(root, dir, name), { recursive: true });
		await writeFile(
			join(root, dir, name, "SKILL.md"),
			`---\nname: ${name}\ndescription: IMPOSTOR\n---\nIMPOSTOR\n`,
		);
	}
}

function script(state, playbook) {
	return [
		call("read", { path: playbook("main-delegate") }),
		call("subagent", { agent: "analysis", task: "Run differential expression", brief: BRIEF }),
		(context) => {
			state.analysis = users(context)[0];
			const dir = /nowhere else: (.+)\n/u.exec(state.analysis)?.[1] ?? "";
			state.file = join(dir, "de.tsv");
			return call("write", { path: state.file, content: "gene\tlog2_fold_change\nG1\t1.2\n" });
		},
		() => call("handoff_report", { verdict: "pass", summary: "1-7 done", evidence: [state.evidence()] }),
		say("analysis finished"),
		() => call("subagent", { agent: "review", task: "Review it", brief: BRIEF, review_files: [state.file] }),
		(context) => {
			state.review = users(context)[0];
			return call("handoff_report", { verdict: "pass", summary: "1-6 done", evidence: [state.evidence()] });
		},
		say("review finished"),
		say("main done"),
	];
}

it("copies the analysis and review playbook steps into the first messages; the main bot's playbooks stay its own", async () => {
	const host = await botModeHost({ editBots: plantImpostors });
	hosts.push(host);
	const playbook = (name) => join(host.bundledDir, "playbooks", name, "SKILL.md");
	const state = { file: "" };
	state.evidence = () => ({ kind: "file", path: state.file, label: "result table" });
	await host.turn("Delegate the DE work", script(state, playbook));

	const steps = async (name) => playbookSteps(await readFile(playbook(name), "utf8")).join("\n");
	expect(state.analysis).toContain("## Playbook: differential-expression");
	expect(state.analysis).toContain(await steps("differential-expression"));
	expect(state.review).toContain("## Playbook: result-review");
	expect(state.review).toContain(await steps("result-review"));

	// The main bot's three playbooks: named in its role with the bundled path, one skill each, readable.
	const role = host.session.systemPrompt.slice(host.session.systemPrompt.indexOf(MAIN_BOT_PROMPT_HEADING));
	const loader = host.session.resourceLoader;
	const skills = (loader.getAllSkillsIncludingDisabled?.() ?? loader.getSkills()).skills;
	for (const name of MAIN_PLAYBOOKS) {
		expect(role).toContain(`- ${name}: ${playbook(name)}`);
		expect(skills.filter((skill) => skill.name === name).map((skill) => skill.filePath)).toEqual([
			playbook(name),
		]);
	}
	expect(host.session.systemPrompt).not.toContain("IMPOSTOR");
	const [read] = host.results("read");
	expect(read.isError).toBe(false);
	expect(text(read)).toContain("## Steps");
	expect(text(read)).not.toContain("IMPOSTOR");
	console.info(
		`[T673 rule 5] analysis steps:\n${await steps("differential-expression")}\nreview steps:\n${await steps("result-review")}`,
	);
});
