import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { AGENT_WORK_REL, GITIGNORE_LINE } from "@drone/shared/harness-contracts";
import { agentWorkRoot } from "@drone/shared/harness-contracts/node";

export { AGENT_WORK_REL, GITIGNORE_LINE, validateTopic } from "@drone/shared/harness-contracts";
export { agentWorkRoot };

const execFileAsync = promisify(execFile);

export function defaultChannelRoot(agentDir: string): string {
	return join(agentDir, "drone", "channel");
}

export function channelRoot(cwd: string): string {
	return join(agentWorkRoot(cwd), "channel");
}

export function specRoot(cwd: string): string {
	return join(agentWorkRoot(cwd), "spec");
}

export function planRoot(cwd: string): string {
	return join(agentWorkRoot(cwd), "plan");
}

export function topicDir(root: string, topic: string): string {
	return join(root, topic);
}

export type GitignoreOutcome = "ignored" | "appended" | "not-git" | "skipped";

export interface InitResult {
	created: string[];
	gitignore: GitignoreOutcome;
	alreadyInitialized: boolean;
}

async function checkIgnored(cwd: string): Promise<"ignored" | "not-ignored" | "not-git"> {
	try {
		await execFileAsync("git", ["check-ignore", "-q", AGENT_WORK_REL], {
			cwd,
			timeout: 5000,
		});
		return "ignored";
	} catch (err) {
		const code = (err as { code?: number | string }).code;
		if (code === 1) return "not-ignored";
		return "not-git";
	}
}

async function ensureDir(dir: string): Promise<boolean> {
	try {
		await stat(dir);
		return false;
	} catch {
		await mkdir(dir, { recursive: true });
		return true;
	}
}

export async function ensureChannelRoot(root: string): Promise<boolean> {
	return ensureDir(root);
}

export async function ensureAgentWorkInit(cwd: string): Promise<InitResult> {
	const dirs = [agentWorkRoot(cwd), channelRoot(cwd), specRoot(cwd), planRoot(cwd)];
	let alreadyInitialized = true;
	const created: string[] = [];
	for (const dir of dirs) {
		const isNew = await ensureDir(dir);
		if (isNew) {
			created.push(dir);
			alreadyInitialized = false;
		}
	}

	let gitignore: GitignoreOutcome = "skipped";
	const ignoreState = await checkIgnored(cwd);
	if (ignoreState === "ignored") {
		gitignore = "ignored";
	} else if (ignoreState === "not-ignored") {
		const gitignorePath = join(cwd, ".gitignore");
		let existing = "";
		try {
			existing = await readFile(gitignorePath, "utf8");
		} catch {
			existing = "";
		}
		const lines = existing.split(/\r?\n/);
		if (lines.some((l) => l.trim() === GITIGNORE_LINE || l.trim() === AGENT_WORK_REL)) {
			gitignore = "ignored";
		} else {
			const prefix = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
			await appendFile(gitignorePath, `${prefix}${GITIGNORE_LINE}\n`);
			gitignore = "appended";
		}
	} else {
		gitignore = "not-git";
	}

	return { created, gitignore, alreadyInitialized };
}
