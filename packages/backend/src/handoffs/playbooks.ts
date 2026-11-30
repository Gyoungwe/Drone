import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BundledBots } from "../bots/catalog";
import { bundledDigest } from "../bots/identity";

/**
 * 工作方案（规则 5）：随包只读的技能文件 `<随包 bots 目录>/playbooks/<名字>/SKILL.md`，
 * 与自带定义同一份编进程序的摘要清单（键 `playbooks/<名字>/SKILL.md`）。
 * 「## Steps」一节里的编号步骤由宿主原样列进子会话的第一条消息。
 */
export interface Playbook {
	name: string;
	/** 步骤原文（每条一行，含编号，如 `1. Read …`）。 */
	steps: string[];
}

const PLAYBOOK_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function playbookKey(name: string): string {
	return `playbooks/${name}/SKILL.md`;
}

/** 取「## Steps」一节里以「数字. 」开头的行，原样保留。 */
export function playbookSteps(content: string): string[] {
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	const start = lines.findIndex((line) => /^##\s+Steps\s*$/.test(line));
	if (start < 0) return [];
	const steps: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (/^#{1,2}\s/.test(line)) break;
		if (/^\d+\.\s+\S/.test(line)) steps.push(line.trimEnd());
	}
	return steps;
}

/**
 * 读一份随包工作方案并核对清单摘要。名字不合法、不在清单里、摘要不符或没有步骤都抛错
 * （调用方不带这份方案，不会带一份被改过的方案干活）。
 */
export async function bundledPlaybook(bundled: BundledBots | undefined, name: string): Promise<Playbook> {
	const { content } = await verifiedPlaybookFile(bundled, name);
	const steps = playbookSteps(content);
	if (!steps.length) throw new Error(`playbook-invalid: ${name} has no numbered steps`);
	return { name, steps };
}

/** 一份随包工作方案的路径与内容，核对过清单摘要（不合法、不在清单里或摘要不符都抛错）。 */
export async function verifiedPlaybookFile(
	bundled: BundledBots | undefined,
	name: string,
): Promise<{ path: string; content: string }> {
	if (!PLAYBOOK_NAME.test(name)) throw new Error(`playbook-invalid: ${name}`);
	const expected = bundled?.digests[playbookKey(name)];
	if (!bundled || !expected) throw new Error(`playbook-unverified: ${name}`);
	const path = join(bundled.dir, "playbooks", name, "SKILL.md");
	const content = await readFile(path, "utf8");
	if (bundledDigest(content) !== expected) throw new Error(`playbook-unverified: ${name}`);
	return { path, content };
}
