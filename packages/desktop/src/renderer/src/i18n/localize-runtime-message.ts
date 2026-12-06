import type { Language } from "./index";
import {
	ANTIGRAVITY_EN_TO_ZH,
	EXTENSION_EN_TO_ZH,
	GENERIC_EN_TO_ZH,
	type MessageRule,
	ZH_TO_EN_RULES,
} from "./localize-runtime-rules";

const LEADING_ERROR_PREFIX = /^(?:Error:\s*)+/i;
const AGENT_EXECUTOR_PREFIX = /^(?:⚠\s*)?agent executor error:\s*/i;
const TOOL_FAILED_RE = /^Tool\s+([A-Za-z0-9_.:/-]+)\s+failed:\s*([\s\S]+)$/i;
const EXT_PREFIX_RE = /^(pi-core|pi-knowledge|pi-bots|pi-studio):\s*([\s\S]+)$/i;
const ZH_EXT_PREFIX_RE = /^(核心扩展|知识库扩展|助手扩展|工作台扩展)[：:]\s*([\s\S]+)$/;
const SKILL_INDEX_PREFIX_RE = /^(?:能力索引(?:诊断)?|Capability index(?:\s+diagnostics)?)[：:]\s*/i;

const EXT_NAME_ZH: Record<string, string> = {
	"pi-core": "核心扩展",
	"pi-knowledge": "知识库扩展",
	"pi-bots": "助手扩展",
	"pi-studio": "工作台扩展",
};

const EXT_NAME_EN: Record<string, string> = {
	核心扩展: "pi-core",
	知识库扩展: "pi-knowledge",
	助手扩展: "pi-bots",
	工作台扩展: "pi-studio",
};

function applyRules(text: string, rules: readonly MessageRule[]): string | null {
	for (const rule of rules) {
		const match = rule.pattern.exec(text);
		if (match) return rule.replace(match);
	}
	return null;
}

const ALREADY_LOCALIZED_ZH_RE =
	/^(?:身份验证失败|访问被拒绝|未找到请求的模型|请求过于频繁|上游模型服务|网络连接|无法连接|无法解析|网络请求失败|操作已取消|当前移动端|当前工作目录|API 密钥或登录凭证无效|工具\s+\S+\s+调用失败|核心扩展|知识库扩展|助手扩展|工作台扩展|审计提示：|Antigravity\s+(?:本地服务|响应流|配额))/;

function localizeZh(text: string): string {
	if (ALREADY_LOCALIZED_ZH_RE.test(text)) return text;

	const specific = applyRules(text, ANTIGRAVITY_EN_TO_ZH) ?? applyRules(text, EXTENSION_EN_TO_ZH);
	if (specific) return specific;

	const toolMatch = TOOL_FAILED_RE.exec(text);
	if (toolMatch?.[1] && toolMatch[2]) {
		const inner = localizeRuntimeMessage(toolMatch[2].trim(), "zh");
		return `工具 ${toolMatch[1]} 调用失败：${inner}`;
	}

	const extMatch = EXT_PREFIX_RE.exec(text);
	if (extMatch?.[1] && extMatch[2]) {
		const label = EXT_NAME_ZH[extMatch[1].toLowerCase()] ?? extMatch[1];
		const inner = localizeRuntimeMessage(extMatch[2].trim(), "zh");
		return `${label}：${inner}`;
	}

	return applyRules(text, GENERIC_EN_TO_ZH) ?? text;
}

function localizeEn(text: string): string {
	const direct = applyRules(text, ZH_TO_EN_RULES);
	if (direct) return direct;

	const extMatch = ZH_EXT_PREFIX_RE.exec(text);
	if (extMatch?.[1] && extMatch[2]) {
		const label = EXT_NAME_EN[extMatch[1]] ?? extMatch[1];
		const inner = localizeRuntimeMessage(extMatch[2].trim(), "en");
		return `${label}: ${inner}`;
	}

	if (SKILL_INDEX_PREFIX_RE.test(text)) {
		const rest = text.replace(SKILL_INDEX_PREFIX_RE, "").trim();
		return `Capability index: ${localizeRuntimeMessage(rest, "en")}`;
	}

	return text;
}

/**
 * 将运行时底层报错、扩展通知与登录提示映射为当前界面语言（zh / en）。
 * 纯函数、幂等、空串安全；保留关键状态码、模型名、计数与路径等诊断信息。
 */
export function localizeRuntimeMessage(raw: string, language: Language): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";

	const stripped = trimmed.replace(LEADING_ERROR_PREFIX, "").trim();
	if (!stripped) return "";

	if (AGENT_EXECUTOR_PREFIX.test(stripped)) {
		const inner = stripped.replace(AGENT_EXECUTOR_PREFIX, "").trim();
		if (!inner) return language === "zh" ? "模型执行器返回错误" : "Agent executor error";
		return localizeRuntimeMessage(inner, language);
	}

	return language === "zh" ? localizeZh(stripped) : localizeEn(stripped);
}
