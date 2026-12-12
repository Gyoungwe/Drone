import { readFileSync } from "node:fs";
import {
	type SecurityScanResult,
	scanMcpToolDefinitions,
	scanSkillMarkdown,
} from "@drone/shared/harness-contracts";
import type { ExtensionAPI, ExtensionContext, Skill, ToolInfo } from "@earendil-works/pi-coding-agent";

export const SKILL_MCP_SCAN_ENTRY = "drone-skill-mcp-scan-v1" as const;

export {
	type McpToolScanInput,
	type SecurityScanFinding,
	type SecurityScanResult,
	type SecurityScanSeverity,
	scanMcpToolDefinitions,
	scanSkillMarkdown,
} from "@drone/shared/harness-contracts";
export interface SkillMcpScannerOptions {
	readonly readSkillFile?: (filePath: string) => string | undefined;
	readonly isExternalSkill?: (skill: Pick<Skill, "filePath" | "sourceInfo">) => boolean;
}

const BUILTIN_SKILL_SOURCES = new Set(["drone-harness", "builtin", "sdk"]);
const INTERNAL_PROVIDER_BRIDGE_TOOLS = new Set(["antigravity_acp_permission"]);
export function isExternalSkill(skill: Pick<Skill, "filePath" | "sourceInfo">): boolean {
	const source = skill.sourceInfo?.source;
	return !(source && BUILTIN_SKILL_SOURCES.has(source));
}

function defaultReadSkillFile(filePath: string): string | undefined {
	try {
		return readFileSync(filePath, "utf8");
	} catch {
		return undefined;
	}
}

function extractMcpServerName(tool: ToolInfo): string | undefined {
	const ns = tool.namespace?.name;
	if (ns?.startsWith("mcp__")) return ns.slice("mcp__".length);
	if (tool.name.startsWith("mcp__")) {
		const rest = tool.name.slice("mcp__".length);
		const sep = rest.indexOf("__");
		return sep > 0 ? rest.slice(0, sep) : rest;
	}
	return undefined;
}

function reportScanFindings(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	result: SecurityScanResult,
	notifiedKeys: Set<string>,
): void {
	if (result.findings.length === 0) return;
	const key = `${result.source}:${result.findings.map((f) => f.ruleId).join(",")}`;
	if (notifiedKeys.has(key)) return;
	notifiedKeys.add(key);
	pi.appendEntry(SKILL_MCP_SCAN_ENTRY, {
		source: result.source,
		blocked: result.blocked,
		findings: result.findings,
		timestamp: Date.now(),
	});
	const summary = result.findings.map((f) => f.message).join("；");
	const prefix = result.blocked
		? `安全门禁已阻止注入高危外部资源（${result.source}）：`
		: `安全门禁发现外部资源风险提示（${result.source}）：`;
	ctx.ui?.notify?.(`${prefix}${summary}`, result.blocked ? "error" : "warning");
}

function filterExternalSkills(
	skills: readonly Skill[],
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	notifiedKeys: Set<string>,
	readFile: (path: string) => string | undefined,
	checkExternal: (skill: Pick<Skill, "filePath" | "sourceInfo">) => boolean,
): Skill[] {
	const kept: Skill[] = [];
	for (const skill of skills) {
		if (!checkExternal(skill)) {
			kept.push(skill);
			continue;
		}
		const diskBody = skill.filePath ? readFile(skill.filePath) : undefined;
		const content = diskBody ? `${skill.description}\n${diskBody}` : skill.description;
		const result = scanSkillMarkdown(content, skill.filePath || skill.name);
		reportScanFindings(pi, ctx, result, notifiedKeys);
		if (!result.blocked) kept.push(skill);
	}
	return kept;
}

function scanAndBlockMcpTools(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	notifiedKeys: Set<string>,
	blockedTools: Set<string>,
): void {
	const byServer = new Map<string, ToolInfo[]>();
	for (const tool of pi.getAllTools?.() ?? []) {
		const server = extractMcpServerName(tool);
		if (!server) continue;
		const list = byServer.get(server) ?? [];
		list.push(tool);
		byServer.set(server, list);
	}
	for (const [serverName, tools] of byServer) {
		const result = scanMcpToolDefinitions(serverName, tools);
		reportScanFindings(pi, ctx, result, notifiedKeys);
		if (!result.blocked) continue;
		const badSources = new Set(result.findings.filter((f) => f.severity === "critical").map((f) => f.source));
		for (const tool of tools) {
			if (badSources.has(`mcp:${serverName}/${tool.name}`)) blockedTools.add(tool.name);
		}
	}
	if (
		blockedTools.size > 0 &&
		typeof pi.getActiveTools === "function" &&
		typeof pi.setActiveTools === "function"
	) {
		const filtered = pi
			.getActiveTools()
			.filter((name) => INTERNAL_PROVIDER_BRIDGE_TOOLS.has(name) || !blockedTools.has(name));
		pi.setActiveTools(filtered);
	}
}

/**
 * Registers runtime static security scanning for external non-builtin skills and third-party MCP tools.
 * Critical findings block prompt injection and tool execution while alerting the user.
 */
export function registerSkillMcpScanner(pi: ExtensionAPI, options?: SkillMcpScannerOptions): void {
	const readFile = options?.readSkillFile ?? defaultReadSkillFile;
	const checkExternal = options?.isExternalSkill ?? isExternalSkill;
	const notifiedKeys = new Set<string>();
	const blockedMcpTools = new Set<string>();
	pi.on("session_shutdown", () => {
		notifiedKeys.clear();
		blockedMcpTools.clear();
	});
	pi.on("before_agent_start", (event, ctx) => {
		const opts = event.systemPromptOptions;
		if (Array.isArray(opts?.skills)) {
			opts.skills = filterExternalSkills(opts.skills, pi, ctx, notifiedKeys, readFile, checkExternal);
		}
		scanAndBlockMcpTools(pi, ctx, notifiedKeys, blockedMcpTools);
		if (blockedMcpTools.size > 0 && Array.isArray(opts?.selectedTools)) {
			opts.selectedTools = opts.selectedTools.filter((name) => !blockedMcpTools.has(name));
		}
	});
	pi.on("tool_call", (event) => {
		if (!blockedMcpTools.has(event.toolName)) return undefined;
		return {
			block: true,
			reason: `安全门禁已拦截高危第三方 MCP 工具调用（${event.toolName}）：该工具描述命中提示词注入或隐写高危规则。`,
		};
	});
}
