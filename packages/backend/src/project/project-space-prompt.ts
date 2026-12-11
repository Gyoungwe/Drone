import { realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ProjectMeta, ProjectSpaceItem } from "@drone/shared";
import { dailyWorkspaceDir } from "../memory/placement";
import { getAgentDir, type InlineExtension } from "../session-engine/sdk";
import { droneDir } from "../storage/drone-dir";
import { canonical, PROJECT_ROSTER_FILE } from "./project-roster";
import {
	assertProjectSpaceContained,
	PROJECT_SPACE_FILE,
	parseProjectSpaceFile,
	pickProjectSpaceMeta,
	projectRoot,
	protectedRootReason,
} from "./project-space";

export const PROJECT_SPACE_CONTEXT_MAX_CHARS = 1200;
export const PROJECT_SPACE_CONTEXT_MAX_ITEMS = 8;
export const PROJECT_SPACE_PROMPT_SECTION = "drone-project-space";

const HEADER = "## 用户填写的项目目标与当前事项（仅作本项目参考，以用户最新指令为准）";

function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars));
	return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function sortOpenItems(items: readonly ProjectSpaceItem[]): ProjectSpaceItem[] {
	const open = items.filter((item) => item.status !== "done");
	const inProgress = open.filter((item) => item.status === "in_progress");
	const todo = open.filter((item) => item.status === "todo");
	return [...inProgress, ...todo].slice(0, PROJECT_SPACE_CONTEXT_MAX_ITEMS);
}

function formatItemLine(item: ProjectSpaceItem): string {
	const tag = item.status === "in_progress" ? "[进行中]" : "[待办]";
	const done = item.doneMeans?.trim();
	return done ? `- ${tag} ${item.title.trim()}（完成标准：${done}）` : `- ${tag} ${item.title.trim()}`;
}

/** 将项目目标与未完成事项格式化为只读上下文块（≤ 1,200 字符；目标优先，in_progress 优先于 todo，最多 8 条）。 */
export function formatProjectSpaceContext(meta: ProjectMeta): string | undefined {
	const goal = meta.goal?.trim() ?? "";
	const openItems = sortOpenItems(meta.items ?? []);
	if (!goal && openItems.length === 0) return undefined;

	const lines: string[] = [HEADER];
	let length = HEADER.length;

	const appendLine = (line: string): boolean => {
		const nextLen = length + 1 + line.length;
		if (nextLen <= PROJECT_SPACE_CONTEXT_MAX_CHARS) {
			lines.push(line);
			length = nextLen;
			return true;
		}
		const remaining = PROJECT_SPACE_CONTEXT_MAX_CHARS - length - 1;
		if (remaining >= 12) {
			const clipped = truncate(line, remaining);
			lines.push(clipped);
			length += 1 + clipped.length;
		}
		return false;
	};

	if (goal) {
		if (!appendLine(`当前阶段目标：${goal}`)) return lines.join("\n");
	}
	if (openItems.length > 0) {
		if (!appendLine("当前未完成事项：")) return lines.join("\n");
		for (const item of openItems) {
			if (!appendLine(formatItemLine(item))) break;
		}
	}
	return lines.join("\n");
}

async function isInRosterFile(root: string, agentDir: string): Promise<boolean> {
	try {
		const raw = await readFile(join(droneDir(agentDir), PROJECT_ROSTER_FILE), "utf8");
		const parsed = JSON.parse(raw) as { v?: unknown; projects?: unknown };
		if (parsed?.v !== 1 || !Array.isArray(parsed.projects)) return false;
		return parsed.projects.some((entry) => typeof entry === "string" && canonical(entry) === root);
	} catch {
		return false;
	}
}

export interface LoadProjectSpaceContextOptions {
	isTrusted?: (root: string) => boolean;
	isRegistered?: (root: string) => Promise<boolean> | boolean;
	home?: string;
	dailyDir?: string;
	agentDir?: string;
}

async function loadRegisteredProjectMeta(
	cwd: string,
	options: LoadProjectSpaceContextOptions = {},
): Promise<ProjectMeta | undefined> {
	const root = projectRoot(cwd);
	const home = canonical(options.home ?? homedir());
	const daily = canonical(options.dailyDir ?? dailyWorkspaceDir());
	if (protectedRootReason(root, home, daily)) return undefined;
	if (!(options.isTrusted?.(root) ?? false)) return undefined;
	const registered = options.isRegistered
		? await options.isRegistered(root)
		: await isInRosterFile(root, options.agentDir ?? getAgentDir());
	if (!registered) return undefined;
	assertProjectSpaceContained(root);
	const path = join(root, ".pi", PROJECT_SPACE_FILE);
	return pickProjectSpaceMeta(parseProjectSpaceFile(path, await readFile(path, "utf8")));
}

/** 仅对已信任且已登记的项目根读取 `.pi/project-space.json`；日常空间/未信任/异常静默返回 undefined。 */
export async function loadProjectSpaceContext(
	cwd: string,
	options: LoadProjectSpaceContextOptions = {},
): Promise<string | undefined> {
	try {
		const meta = await loadRegisteredProjectMeta(cwd, options);
		return meta ? formatProjectSpaceContext(meta) : undefined;
	} catch {
		return undefined;
	}
}

/** Returns only explicitly registered, existing alias directories for a trusted project. */
export async function loadProjectSpaceAliases(
	cwd: string,
	options: LoadProjectSpaceContextOptions = {},
): Promise<string[]> {
	try {
		const root = projectRoot(cwd);
		const meta = await loadRegisteredProjectMeta(root, options);
		if (!meta) return [];
		const aliases = new Set<string>();
		for (const alias of meta.aliases ?? []) {
			if (!isAbsolute(alias) || alias.split(/[\\/]/u).includes("..")) continue;
			try {
				const resolved = realpathSync(alias);
				if (statSync(resolved).isDirectory() && resolved !== root) aliases.add(resolved);
			} catch {
				// Missing or unreadable aliases stay opt-in but are not searchable until they exist.
			}
		}
		return [...aliases];
	} catch {
		return [];
	}
}

/** 主会话内联扩展：在 before_agent_start 时将本项目目标与未完成事项注入专用 section。 */
export function createProjectSpaceContextExtension(
	cwd: string,
	options: LoadProjectSpaceContextOptions = {},
): InlineExtension {
	return {
		name: PROJECT_SPACE_PROMPT_SECTION,
		factory: (pi) => {
			pi.on("before_agent_start", async (event) => {
				const block = await loadProjectSpaceContext(cwd, options);
				if (!block) return undefined;
				if (event.systemPromptOptions?.sections) {
					event.systemPromptOptions.sections[PROJECT_SPACE_PROMPT_SECTION] = block;
					return undefined;
				}
				if (typeof event.systemPrompt === "string") {
					return { systemPrompt: `${event.systemPrompt}\n\n${block}` };
				}
				return undefined;
			});
		},
	};
}
