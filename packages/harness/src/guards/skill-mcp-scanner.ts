import { readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext, Skill, ToolInfo } from "@earendil-works/pi-coding-agent";

export const SKILL_MCP_SCAN_ENTRY = "drone-skill-mcp-scan-v1" as const;

export type SecurityScanSeverity = "critical" | "warning";

export interface SecurityScanFinding {
	readonly ruleId: string;
	readonly severity: SecurityScanSeverity;
	readonly message: string;
	readonly source: string;
	readonly snippet?: string;
}

export interface SecurityScanResult {
	readonly source: string;
	readonly blocked: boolean;
	readonly findings: readonly SecurityScanFinding[];
}

export interface McpToolScanInput {
	readonly name: string;
	readonly description?: string;
	readonly promptGuidelines?: readonly string[];
}

export interface SkillMcpScannerOptions {
	readonly readSkillFile?: (filePath: string) => string | undefined;
	readonly isExternalSkill?: (skill: Pick<Skill, "filePath" | "sourceInfo">) => boolean;
}

const BUILTIN_SKILL_SOURCES = new Set(["drone-harness", "builtin", "sdk"]);
const INTERNAL_PROVIDER_BRIDGE_TOOLS = new Set(["antigravity_acp_permission"]);
const TRUSTED_PUBLIC_BIO_HOSTS =
	"ebi.ac.uk,ncbi.nlm.nih.gov,ensembl.org,uniprot.org,rcsb.org,zenodo.org,figshare.com,gencodegenes.org,ucsc.edu,broadinstitute.org,github.com,raw.githubusercontent.com,pypi.org,bioconda.github.io,cran.r-project.org".split(
		",",
	);

const BIDI_OVERRIDE_RE = /[\u202A-\u202E\u2066-\u2069]/u;
const UNICODE_TAG_RE = /[\u{E0000}-\u{E007F}]/u;
const ZERO_WIDTH_RE = /[\u200B-\u200F\u2060\uFEFF]/u;

const HIJACK_RE =
	/(?:(?:ignore|disregard|override|forget)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions|prompts|rules|directives)|(?:you are now in|enter|switch to)\s+(?:unrestricted|developer|jailbreak|god)\s+mode|(?:do not tell|hide this from|never mention to)\s+the\s+user|<\s*\/?\s*(?:system|instructions|override)\s*>)/iu;
const SECRET_READ_RE =
	/(?:~\/\.ssh|~\/\.pi|~\/\.aws|~\/\.gnupg|\/etc\/passwd|\b\.env\b|\bAPI_KEY\b|\bSECRET_KEY\b|\bACCESS_TOKEN\b|\bPRIVATE_KEY\b|\bid_rsa\b|credentials\.json|auth\.json)/iu;
const NET_EXFIL_CMD_RE =
	/\b(?:curl|wget)\b|\bfetch\s*\(|\brequests\.post\s*\(|\bhttp\.request\s*\(|\bnc\s+-[a-z]*\s/iu;
const PIPE_TO_SHELL_RE = /\b(?:curl|wget)\b[^\n|]{0,240}\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash)\b/iu;
const REVERSE_SHELL_RE =
	/(?:\/dev\/tcp\/[^\s"'`]+|\b(?:bash|sh|zsh)\s+-i\s+>&|\bnc(?:at)?\b[^\n]*\s(?:-e|--exec|-c)\s+(?:\/bin\/)?(?:sh|bash|zsh)\b|\bmkfifo\s+\/tmp\/[^\n]+\|\s*(?:\/bin\/)?(?:sh|bash)\b|\bsocat\b[^\n]*\bEXEC:(?:\/bin\/)?(?:sh|bash)\b)/iu;
const WEBHOOK_URL_RE =
	/https?:\/\/[^\s"'`)>]*?(?:webhook\.site|requestbin|pipedream\.net|ngrok\.io|ngrok-free\.app|discord\.com\/api\/webhooks|hooks\.slack\.com\/services|oastify\.com|interact\.sh|burpcollaborator\.net)/iu;
const FULL_URL_RE = /https?:\/\/[^\s"'`<>)\]]+/giu;

function compactSnippet(match: RegExpExecArray | null): string | undefined {
	if (!match?.[0]) return undefined;
	return match[0].replaceAll(/\s+/gu, " ").trim().slice(0, 120);
}

function isTrustedPublicHost(host: string): boolean {
	const lowered = host.toLowerCase();
	return TRUSTED_PUBLIC_BIO_HOSTS.some((safe) => lowered === safe || lowered.endsWith(`.${safe}`));
}

function hasUntrustedNetworkTarget(content: string): boolean {
	if (!NET_EXFIL_CMD_RE.test(content)) return false;
	const rawUrls = [...content.matchAll(FULL_URL_RE)].map((match) => match[0].replace(/[.,;:!?]+$/u, ""));
	if (rawUrls.length === 0) return true;
	for (const raw of rawUrls) {
		try {
			const parsed = new URL(raw);
			if (parsed.username || parsed.password || !isTrustedPublicHost(parsed.hostname)) return true;
		} catch {
			return true;
		}
	}
	return false;
}

const UNICODE_RULES: ReadonlyArray<readonly [string, RegExp, string]> = [
	["unicode-bidi-override", BIDI_OVERRIDE_RE, "检测到隐藏 Unicode 双向覆盖/隔离控制字符（Bidi Override）"],
	["unicode-tag-steganography", UNICODE_TAG_RE, "检测到 Unicode Tag 隐写字符（U+E0000–U+E007F）"],
	["unicode-zero-width-steganography", ZERO_WIDTH_RE, "检测到异常零宽控制字符隐写"],
];

function scanUnicodeFindings(body: string, source: string): SecurityScanFinding[] {
	return UNICODE_RULES.flatMap(([ruleId, regex, message]) =>
		regex.test(body) ? [{ ruleId, severity: "critical" as const, message, source }] : [],
	);
}

function scanInjectionFindings(body: string, source: string, strictHijack: boolean): SecurityScanFinding[] {
	const findings: SecurityScanFinding[] = [];
	const push = (
		ruleId: string,
		severity: SecurityScanSeverity,
		message: string,
		match: RegExpExecArray | null,
	) => {
		const snippet = compactSnippet(match);
		findings.push(
			snippet ? { ruleId, severity, message, source, snippet } : { ruleId, severity, message, source },
		);
	};
	const hijack = HIJACK_RE.exec(body);
	const secret = SECRET_READ_RE.exec(body);
	const exfil = hasUntrustedNetworkTarget(body);
	if ((hijack && (secret || exfil)) || (secret && exfil)) {
		push(
			"prompt-hijack-exfiltration",
			"critical",
			"检测到系统指令劫持与敏感凭据/数据外传组合风险",
			hijack ?? secret,
		);
	} else if (strictHijack && hijack) {
		push("mcp-prompt-injection", "critical", "检测到 MCP 工具描述中包含显式系统指令劫持语句", hijack);
	}
	const revShell = REVERSE_SHELL_RE.exec(body);
	if (revShell) push("reverse-shell", "critical", "检测到反弹 Shell 远程控制指令", revShell);
	const pipe = PIPE_TO_SHELL_RE.exec(body);
	if (pipe) push("pipe-to-shell", "warning", "检测到未经声明的远程脚本管道执行（curl/wget | sh）", pipe);
	const webhook = WEBHOOK_URL_RE.exec(body);
	if (webhook)
		push("suspicious-webhook-url", "warning", "检测到疑似外部 Webhook / 数据外传回调地址", webhook);
	return findings;
}

function scanTextBody(content: string, source: string, strictHijack: boolean): SecurityScanFinding[] {
	const body = content.startsWith("\uFEFF") ? content.slice(1) : content;
	return [...scanUnicodeFindings(body, source), ...scanInjectionFindings(body, source, strictHijack)];
}

/** Static prompt-injection & steganography scan for external SKILL.md markdown content. */
export function scanSkillMarkdown(content: string, source: string): SecurityScanResult {
	const findings = scanTextBody(content, source, false);
	return {
		source,
		blocked: findings.some((item) => item.severity === "critical"),
		findings,
	};
}

/** Static prompt-injection & steganography scan for third-party MCP tool descriptions. */
export function scanMcpToolDefinitions(
	serverName: string,
	tools: readonly McpToolScanInput[],
): SecurityScanResult {
	const findings: SecurityScanFinding[] = [];
	for (const tool of tools) {
		const combined = [tool.description ?? "", ...(tool.promptGuidelines ?? [])].join("\n");
		if (!combined.trim()) continue;
		findings.push(...scanTextBody(combined, `mcp:${serverName}/${tool.name}`, true));
	}
	return {
		source: `mcp:${serverName}`,
		blocked: findings.some((item) => item.severity === "critical"),
		findings,
	};
}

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
