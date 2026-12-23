import { existsSync, readFileSync } from "node:fs";
import type { LoadSkillsResult } from "@earendil-works/pi-coding-agent";
import type { ScheduleUpdatedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { BotHostRuntime } from "../../bots/host-runtime";
import type { PiBotsDefinition } from "../../extensions/pi-bots-store";
import { buildChildCalendarExtension, isReadOnlyCalendarBot } from "../../services/session-calendar";
import { readSessionMcpConfig } from "../../session-engine/mcp-config";
import {
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	type InlineExtension,
	parseFrontmatter,
	TOOL_SEARCH_TOOL_NAME,
} from "../../session-engine/sdk";
import { CALENDAR_TOOL_NAME } from "../calendar-tool";
import { MAX_DIRECT_CHILD_TOOLS } from "./child-extensions";

function normalizeNames(values: readonly string[] | undefined): string[] {
	if (!values?.length) return [];
	const seen = new Set<string>();
	for (const raw of values) {
		const trimmed = raw.trim();
		if (trimmed) seen.add(trimmed);
	}
	return [...seen];
}

/** Extract `mcpServers` string list from a bot Markdown definition file's YAML frontmatter. */
function parseBotMcpServers(sourcePath: string | undefined): string[] {
	if (!sourcePath || !existsSync(sourcePath)) return [];
	try {
		const { frontmatter } = parseFrontmatter<{ mcpServers?: unknown }>(readFileSync(sourcePath, "utf8"));
		if (!Array.isArray(frontmatter.mcpServers)) return [];
		return normalizeNames(frontmatter.mcpServers.filter((v): v is string => typeof v === "string"));
	} catch {
		return [];
	}
}

/**
 * Resolve the MCP server allowlist for a spawned child bot:
 * 1. Explicit `req.mcpServers` forwarded on `pi-bots:session.spawn/v1`;
 * 2. Frontmatter `mcpServers` from `req.sourcePath` or the resolved roster entry for `req.botId`.
 */
export async function resolveChildMcpServers(
	req: {
		readonly botId: string;
		readonly canonicalCwd: string;
		readonly mcpServers?: readonly string[];
		readonly sourcePath?: string;
	},
	deps: {
		readonly bots?: BotHostRuntime;
		readonly projectTrusted: boolean;
	},
): Promise<string[]> {
	if (req.botId.trim().toLowerCase() === "review") return [];
	const direct = normalizeNames(req.mcpServers);
	if (direct.length) return direct;
	const fromPath = parseBotMcpServers(req.sourcePath);
	if (fromPath.length) return fromPath;
	if (!deps.bots) return [];
	try {
		const roster = await deps.bots.readRoster({ cwd: req.canonicalCwd, projectTrusted: deps.projectTrusted });
		const entry = roster.find((item) => item.id === req.botId);
		if (entry?.mcpServers?.length) return normalizeNames(entry.mcpServers);
		const fromRosterPath = parseBotMcpServers(entry?.sourcePath);
		const removed = new Set(entry?.removedMcpServers ?? []);
		return fromRosterPath.filter((name) => !removed.has(name));
	} catch {
		return [];
	}
}

export interface ChildEffectiveCapabilities {
	readonly skills: string[];
	readonly extensions: string[];
	readonly mcpServers: string[];
	readonly memoryAccess?: PiBotsDefinition["memoryAccess"];
	readonly skillsOverride?: (result: LoadSkillsResult) => LoadSkillsResult;
}

/**
 * Resolve effective skills, extensions, MCP servers, and memoryAccess for a spawned child bot
 * by merging `pi-bots` spawn arguments with the host's verified roster (base + auto-matched
 * domain skills + lightweight user capability overrides).
 */
export async function resolveChildEffectiveCapabilities(
	req: {
		readonly botId: string;
		readonly canonicalCwd: string;
		readonly skills: readonly string[];
		readonly extensions: readonly string[];
		readonly mcpServers?: readonly string[];
		readonly sourcePath?: string;
		readonly memoryAccess?: PiBotsDefinition["memoryAccess"];
	},
	deps: {
		readonly bots?: BotHostRuntime;
		readonly projectTrusted: boolean;
	},
): Promise<ChildEffectiveCapabilities> {
	let entry: PiBotsDefinition | undefined;
	if (deps.bots) {
		try {
			const roster = await deps.bots.readRoster({
				cwd: req.canonicalCwd,
				projectTrusted: deps.projectTrusted,
			});
			entry = roster.find((item) => item.id === req.botId);
		} catch {
			// 名册不可读时回退到 spawn 请求自带参数
		}
	}
	const removedSkills = new Set(entry?.removedSkills ?? []);
	const removedExtensions = new Set(entry?.removedExtensions ?? []);
	const removedMcp = new Set(entry?.removedMcpServers ?? []);
	const skills = normalizeNames([...req.skills, ...(entry?.skills ?? [])]).filter(
		(name) => !removedSkills.has(name),
	);
	const extensions = normalizeNames([...req.extensions, ...(entry?.extensions ?? [])]).filter(
		(name) => !removedExtensions.has(name),
	);
	const mcpServers =
		entry?.mcpServers?.length && !isReviewBot(req.botId)
			? normalizeNames([...(req.mcpServers ?? []), ...entry.mcpServers]).filter(
					(name) => !removedMcp.has(name),
				)
			: (await resolveChildMcpServers(req, deps)).filter((name) => !removedMcp.has(name));
	const allowedSkills = new Set(skills);
	return {
		skills,
		extensions,
		mcpServers,
		memoryAccess: req.memoryAccess ?? entry?.memoryAccess,
		...(skills.length > 0
			? {
					skillsOverride: (result: LoadSkillsResult): LoadSkillsResult => ({
						...result,
						skills: result.skills.filter((skill) => allowedSkills.has(skill.name)),
					}),
				}
			: {}),
	};
}

/** Children use noExtensions, so explicitly mount Pi's factory with only assigned servers. */
export function childMcpExtensions(mcpServers: readonly string[], agentDir: string): InlineExtension[] {
	if (!mcpServers.length) return [];
	return [
		createMcpExtension({
			loadConfig: (ctx) => readSessionMcpConfig(agentDir, ctx.cwd, ctx.isProjectTrusted(), mcpServers),
		}),
	];
}

function isReviewBot(botId: string): boolean {
	return botId.trim().toLowerCase() === "review";
}

function childNeedsToolSearch(
	botId: string,
	mcpServers: readonly string[],
	tools: readonly string[],
): boolean {
	if (isReviewBot(botId)) return false;
	return mcpServers.length > 0 || tools.length > MAX_DIRECT_CHILD_TOOLS;
}

/**
 * Mount Pi 1.8 `tool_search` (and `codemode` when MCP servers are attached) on non-`review` child
 * sessions so Pi's `_isActivatable("mcp__*")` gate allows deferred/codemode MCP tools and larger
 * child tool allowlists (e.g. `analysis`) can activate deferred domain tools on demand.
 */
export function childToolDiscoveryExtensions(options: {
	readonly botId: string;
	readonly mcpServers: readonly string[];
	readonly tools: readonly string[];
}): InlineExtension[] {
	if (!childNeedsToolSearch(options.botId, options.mcpServers, options.tools)) return [];
	return [createToolSearchExtension(), ...(options.mcpServers.length > 0 ? [createCodemodeExtension()] : [])];
}

export function childInlineCalendarExtension(options: {
	readonly agentDir: string;
	readonly cwd: string;
	readonly botId: string;
	readonly botName?: string;
	readonly tools: readonly string[];
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
	readonly onMutated?: (event: ScheduleUpdatedEvent) => void;
}): InlineExtension {
	return buildChildCalendarExtension(options);
}

/**
 * Resolve the static `tools` allowlist passed to `createAgentSession` for a child bot, appending
 * `tool_search` (and `codemode` for MCP-enabled non-`review` bots) when discovery is mounted.
 */
export function resolveChildSessionTools(options: {
	readonly botId: string;
	readonly botName?: string;
	readonly tools: readonly string[];
	readonly mcpServers: readonly string[];
}): string[] {
	const base = options.tools.length ? [...options.tools] : ["read", "grep", "find", "ls"];
	if (isReviewBot(options.botId)) return base;
	if (
		childNeedsToolSearch(options.botId, options.mcpServers, base) &&
		!base.includes(TOOL_SEARCH_TOOL_NAME)
	) {
		base.push(TOOL_SEARCH_TOOL_NAME);
	}
	if (options.mcpServers.length > 0 && !base.includes("codemode")) {
		base.push("codemode");
	}
	if (!isReadOnlyCalendarBot(options.botId, options.botName, base) && !base.includes(CALENDAR_TOOL_NAME)) {
		base.push(CALENDAR_TOOL_NAME);
	}
	return base;
}

export interface BotChildUsageRecord {
	readonly provider: string;
	readonly model: string;
	readonly usage: {
		readonly input: number;
		readonly output: number;
		readonly cacheRead: number;
		readonly cacheWrite: number;
		readonly totalTokens: number;
		readonly cost: {
			readonly input: number;
			readonly output: number;
			readonly cacheRead: number;
			readonly cacheWrite: number;
			readonly total: number;
		};
	};
}

/** Build a Pi 1.8 `pi.appendUsage()`-compatible usage summary from child session stats. */
export function buildChildUsageRecord(
	stats: {
		tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
		cost: number;
	},
	model: { provider: string; id: string } | undefined,
): BotChildUsageRecord | undefined {
	if (!model || !Number.isFinite(stats.tokens.total) || stats.tokens.total <= 0) return undefined;
	return {
		provider: model.provider,
		model: model.id,
		usage: {
			input: stats.tokens.input,
			output: stats.tokens.output,
			cacheRead: stats.tokens.cacheRead,
			cacheWrite: stats.tokens.cacheWrite,
			totalTokens: stats.tokens.total,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: stats.cost },
		},
	};
}
