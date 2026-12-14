import { stripBom } from "../json-utils.ts";

export * from "./skill-bundle-scanner.ts";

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
	const body = stripBom(content);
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
