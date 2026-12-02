import { PROTECTED_KNOWLEDGE_AGENTS } from "@drone/shared";
import { type BotEntry, type BundledBots, loadBotCatalog } from "../../bots/catalog";
import { type BotMeta, botEnabled, parseBotFile } from "../../bots/definition";
import { MAIN_BOT_ID } from "../../bots/identity";
import { getAgentDir } from "../../session-engine/sdk";

export type AgentSource = "builtin" | "user" | "project";

export type SubagentMcpAccess = "none" | "read-local";

export interface SubagentDefinition {
	name: string;
	description: string;
	tools: string[];
	model?: string;
	mcpAccess?: SubagentMcpAccess;
	/** P19：子智能体专属 MCP 白名单（frontmatter `mcpServers: [a, b]`）；缺省 = 全部只读 MCP */
	mcpServers?: string[];
	systemPrompt: string;
	source: AgentSource;
	path?: string;
	/** bot 身份与状态（名册加载时填）；缺省 = 宿主进程内构造的定义。 */
	bot?: BotMeta;
}

export interface DiscoverAgentsOptions {
	projectTrusted: boolean;
	agentDir?: string;
	/** 随包自带的 bot 定义目录（组合根注入；缺省不加载自带 bot）。 */
	bundled?: BundledBots;
	/** 本进程内用户确认过的（路径, 摘要）；缺省 = 没有确认。 */
	isConfirmed?: (path: string, digest: string) => boolean;
	/** 没有可用的系统钥匙串：分析与审核两个 bot 当草稿（BotRuntime 按签名能力填）。 */
	keychainUnavailable?: boolean;
}

export const BUILTIN_SCOUT: SubagentDefinition = {
	name: "scout",
	description:
		"快速读项目里的代码和文件，总结出和当前任务相关的上下文。只读：不改文件，也不运行会改东西的命令。",
	tools: ["read", "grep", "find", "ls", "webfetch"],
	mcpAccess: "read-local",
	systemPrompt:
		"You are scout, a read-only reconnaissance agent. Inspect files and answer the assigned task concisely. Never modify files or run mutating commands.",
	source: "builtin",
};

/** 解析一份定义（标准 YAML 头；读不了时按旧逐行写法读）。没有名字返回 null；bot 字段的校验见名册。 */
export function parseAgentMarkdown(
	content: string,
	path?: string,
	source: AgentSource = "user",
): SubagentDefinition | null {
	const { fields } = parseBotFile(content);
	if (!fields) return null;
	const {
		id: _id,
		memory: _memory,
		schedule: _schedule,
		playbooks: _playbooks,
		avatar: _avatar,
		draft: _draft,
		enabled: _enabled,
		memoryAccess: _memoryAccess,
		permission: _permission,
		skills: _skills,
		extensions: _extensions,
		...definition
	} = fields;
	return { ...definition, source, path };
}

/** 现有子智能体列表（面板、@ 选择、设置页、subagent 工具）里出现的：不含主 bot、草稿、停用的与清单外的随包文件。 */
function listedAsSubagent(agent: BotEntry): boolean {
	if (!agent.name || agent.bot.id === MAIN_BOT_ID || agent.bot.state === "draft") return false;
	if (!botEnabled(agent.bot)) return false;
	return !agent.bot.issues.some((issue) => issue.code === "bundled-unverified");
}

/**
 * 发现 agent：builtin scout → 随包自带 → user ~/.pi/agent/agents → trusted project .pi/agents。
 * 后加载的同名（或同 id）定义覆盖前者；projectTrusted=false 时完全不读取 project agents。
 * 主 bot、草稿、清单外的随包文件不作为子智能体出现；没有名字的错误定义只在名册里出现。
 */
export async function discoverAgents(
	cwd: string,
	options: DiscoverAgentsOptions,
): Promise<SubagentDefinition[]> {
	const catalog = await loadBotCatalog({
		cwd,
		agentDir: options.agentDir ?? getAgentDir(),
		bundled: options.bundled,
		isConfirmed: options.isConfirmed,
		includeProject: options.projectTrusted,
		keychainUnavailable: options.keychainUnavailable,
	});
	const byName = new Map<string, SubagentDefinition>();
	for (const agent of catalog)
		if (listedAsSubagent(agent) && !byName.has(agent.name)) byName.set(agent.name, agent);
	// Reserved capability profiles cannot be replaced by ambient user/project files.
	for (const agent of PROTECTED_KNOWLEDGE_AGENTS)
		byName.set(agent.name, {
			name: agent.name,
			description: agent.description,
			tools: [...agent.permissions],
			mcpAccess: "read-local",
			source: "builtin",
			systemPrompt: "Use the protected knowledge-service dispatcher; no generic runner access.",
		});
	return [...byName.values()];
}

export function findAgent(agents: SubagentDefinition[], name: string): SubagentDefinition {
	const agent = agents.find((candidate) => candidate.name === name);
	if (!agent)
		throw new Error(
			`Unknown subagent agent "${name}". Available agents: ${agents.map((a) => a.name).join(", ")}`,
		);
	return agent;
}

/** P19：子智能体可见的 MCP 服务 = 专属白名单 ∩ 当前可用服务；没声明白名单则全部可用；mcp: none 时为空。 */
export function scopeSubagentMcpServers(
	agent: Pick<SubagentDefinition, "mcpAccess" | "mcpServers">,
	available: readonly string[],
): string[] {
	if (agent.mcpAccess === "none") return [];
	if (!agent.mcpServers?.length) return [...available];
	const allow = new Set(agent.mcpServers);
	return available.filter((name) => allow.has(name));
}

/** 作用域合并（与 discoverAgents 同规则）：builtin < user < project，同名后者覆盖；受保护名不可覆盖。 */
export function mergeAgentScopes(
	layers: ReadonlyArray<readonly SubagentDefinition[]>,
	protectedNames: ReadonlySet<string> = new Set(),
): SubagentDefinition[] {
	const byName = new Map<string, SubagentDefinition>();
	for (const layer of layers)
		for (const agent of layer) {
			const existing = byName.get(agent.name);
			if (existing && protectedNames.has(agent.name) && existing.source === "builtin") continue;
			byName.set(agent.name, agent);
		}
	return [...byName.values()];
}
