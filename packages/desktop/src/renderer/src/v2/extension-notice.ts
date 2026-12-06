import type { Language, MessageKey } from "../i18n";
import { localizeRuntimeMessage } from "../i18n/localize-runtime-message";

/**
 * 扩展通知（插件经 ctx.ui.notify 发来的一段原文）→ 弹层结构：分类标题、来源文件、一句要点、逐项明细。
 * 只做显示整理与后台诊断降噪，不改原意：主目录路径缩写成 ~，路径用行内代码；「要点: "名称": 值; …」拆成列表。
 * 输出交给 PopupText（轻量 Markdown，不渲染链接与 HTML）。
 */
export interface ExtensionNotice {
	/** 识别出的可读分类标题键（缺省回退 toast.extensionNotification） */
	titleKey: MessageKey;
	/** 面向用户的中文/本地化补充解释键（如模型不可用或切换失败） */
	hintKey?: MessageKey;
	/** 开头那段路径的文件名（如 mcp.json）；原文不以路径开头时没有 */
	source?: string;
	/** 来源完整路径（主目录缩写为 ~），给悬停提示 */
	sourcePath?: string;
	body: string;
}

const HOME = /\/(?:Users|home)\/[^/\s"']+/g;
const LEADING_PATH = /^((?:~|\/)[^\s:]+):\s+([\s\S]*)$/;
const PATH_TOKEN = /(^|[\s(])((?:~\/|\/)[\w.~/-]+)/g;
const NAMED_LIST = /^([^"]*?):\s+("[\s\S]*)$/;
const NAMED_ITEM = /^"([^"]+)":\s*([\s\S]*)$/;
const IGNORED_SETTINGS_RE = /\bIgnored settings\b/i;
const MCP_ATTENTION_HEADER_RE = /^MCP servers need attention:/i;
const MCP_STILL_CONNECTING_RE = /^MCP servers are still connecting\b/i;
const MCP_PRECONNECT_NOISE_RE = /^\s*[A-Za-z0-9_-]+:\s+(?:failed\b|needs sign-in)/im;
const MCP_CONFIG_PRECONNECT_RE = /\bmcp\.json\b.*(?:timed?\s*out|timeout|failed|connect)/i;
const SKILL_INDEX_PREFIX_RE = /^(?:能力索引(?:诊断)?|Capability index(?:\s+diagnostics)?)[：:]\s*/i;
const KNOWLEDGE_NOTICE_RE = /\b(?:Knowledge Vault|pi-knowledge)\b|知识库/i;
const MODEL_UNAVAILABLE_RE = /\bModel is no longer available\b/i;
const MODEL_SWITCH_FAILED_RE = /\bCould not switch model\b/i;

const shortenHome = (text: string) => text.replaceAll(HOME, "~");
const codePaths = (text: string) =>
	text.replaceAll(PATH_TOKEN, (_m, lead: string, path: string) => `${lead}\`${path}\``);

/** 「"名称": a, b; "名称": c.」→ 列表项；不是这种写法就返回 undefined */
function namedItems(text: string, language: Language): string[] | undefined {
	const items = text
		.replace(/\.\s*$/, "")
		.split(/;\s*/)
		.map((part) => NAMED_ITEM.exec(part.trim()));
	if (items.some((match) => !match)) return undefined;
	const colon = language === "zh" ? "：" : ": ";
	const sep = language === "zh" ? "、" : ", ";
	return items.map((match) => `- \`${match?.[1]}\`${colon}${match?.[2]?.split(/,\s*/).join(sep)}`);
}

function formatBody(text: string, language: Language): string {
	if (text.includes("\n")) {
		return text
			.split("\n")
			.map((line) => (line.trim() ? localizeRuntimeMessage(line, language) : line))
			.join("\n");
	}
	const named = NAMED_LIST.exec(text);
	const items = named?.[2] ? namedItems(named[2], language) : undefined;
	if (named?.[1] && items) {
		const head = localizeRuntimeMessage(named[1], language);
		return `${codePaths(head)}\n\n${items.join("\n")}`;
	}
	return codePaths(localizeRuntimeMessage(text, language));
}

/**
 * 过滤会话启动期后台扩展产生的无操作诊断刷屏（如配置冗余字段、后台 MCP 预连失败/超时）。
 * 明确的工具调用期错误（severity === "error" 且非预连/配置噪声）仍保留展示。
 */
export function shouldSuppressExtensionNotice(
	message: string,
	severity: "info" | "warning" | "error",
): boolean {
	const trimmed = message.trim();
	if (!trimmed) return true;
	if (IGNORED_SETTINGS_RE.test(trimmed) || MCP_ATTENTION_HEADER_RE.test(trimmed)) return true;
	if (severity !== "error") {
		if (MCP_STILL_CONNECTING_RE.test(trimmed)) return true;
		if (MCP_PRECONNECT_NOISE_RE.test(trimmed)) return true;
		if (MCP_CONFIG_PRECONNECT_RE.test(trimmed)) return true;
	}
	return false;
}

function classifyExtensionNotice(rawText: string): {
	titleKey: MessageKey;
	hintKey?: MessageKey;
	text: string;
} {
	if (SKILL_INDEX_PREFIX_RE.test(rawText)) {
		return {
			titleKey: "toast.extensionSkillIndex",
			text: rawText.replace(SKILL_INDEX_PREFIX_RE, "").trim(),
		};
	}
	if (KNOWLEDGE_NOTICE_RE.test(rawText)) {
		return { titleKey: "toast.extensionKnowledge", text: rawText };
	}
	if (MODEL_UNAVAILABLE_RE.test(rawText)) {
		return {
			titleKey: "toast.extensionModelStatus",
			hintKey: "toast.extensionModelUnavailableHint",
			text: rawText,
		};
	}
	if (MODEL_SWITCH_FAILED_RE.test(rawText)) {
		return {
			titleKey: "toast.extensionModelStatus",
			hintKey: "toast.extensionModelSwitchHint",
			text: rawText,
		};
	}
	return { titleKey: "toast.extensionNotification", text: rawText };
}

export function formatExtensionNotice(message: string, language: Language = "zh"): ExtensionNotice {
	const shortened = shortenHome(message.trim());
	const leading = LEADING_PATH.exec(shortened);
	if (leading?.[1] && leading[2] !== undefined) {
		const sourcePath = leading[1];
		const classified = classifyExtensionNotice(leading[2]);
		return {
			titleKey: classified.titleKey,
			hintKey: classified.hintKey,
			source: sourcePath.split("/").pop(),
			sourcePath,
			body: formatBody(classified.text, language),
		};
	}
	const classified = classifyExtensionNotice(shortened);
	return {
		titleKey: classified.titleKey,
		hintKey: classified.hintKey,
		body: formatBody(classified.text, language),
	};
}
