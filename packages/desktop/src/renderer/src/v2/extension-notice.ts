/**
 * 扩展通知（插件经 ctx.ui.notify 发来的一段原文）→ 弹层结构：来源文件、一句要点、逐项明细。
 * 只做显示整理，不改原意：主目录路径缩写成 ~，路径用行内代码；「要点: "名称": 值; …」拆成列表。
 * 输出交给 PopupText（轻量 Markdown，不渲染链接与 HTML）。
 */
export interface ExtensionNotice {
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

const shortenHome = (text: string) => text.replaceAll(HOME, "~");
const codePaths = (text: string) =>
	text.replaceAll(PATH_TOKEN, (_m, lead: string, path: string) => `${lead}\`${path}\``);

/** 「"名称": a, b; "名称": c.」→ 列表项「`名称`：a、b」；不是这种写法就返回 undefined */
function namedItems(text: string): string[] | undefined {
	const items = text
		.replace(/\.\s*$/, "")
		.split(/;\s*/)
		.map((part) => NAMED_ITEM.exec(part.trim()));
	if (items.some((match) => !match)) return undefined;
	return items.map((match) => `- \`${match?.[1]}\`：${match?.[2]?.split(/,\s*/).join("、")}`);
}

function formatBody(text: string): string {
	if (text.includes("\n")) return text;
	const named = NAMED_LIST.exec(text);
	const items = named?.[2] ? namedItems(named[2]) : undefined;
	if (named?.[1] && items) return `${codePaths(named[1])}\n\n${items.join("\n")}`;
	return codePaths(text);
}

export function formatExtensionNotice(message: string): ExtensionNotice {
	const text = shortenHome(message.trim());
	const leading = LEADING_PATH.exec(text);
	if (!leading?.[1] || leading[2] === undefined) return { body: formatBody(text) };
	const sourcePath = leading[1];
	return { source: sourcePath.split("/").pop(), sourcePath, body: formatBody(leading[2]) };
}
