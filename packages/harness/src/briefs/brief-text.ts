import { scrub } from "../models/scrub.ts";
import { fingerprintOf } from "../router/entries.ts";

/**
 * D3 one-line Chinese briefs, moved from the host's `backend/src/resource-briefs/brief-text.ts` (same prompt,
 * keys, fingerprints and acceptance rules, so the host's existing brief file carries over unchanged).
 */
export const BRIEF_KINDS = ["skill", "repo", "mcp", "plugin", "tool"] as const;
export type BriefKind = (typeof BRIEF_KINDS)[number];

export interface BriefInput {
	kind: BriefKind;
	/** Key is `${kind}:${id}`, the same as the capability index key for skills, tools and MCP servers. */
	id: string;
	name: string;
	description: string;
}

/** Longest brief, in characters (user edits obey it too). */
export const BRIEF_MAX = 60;
/** Most Han characters a model brief may have. */
export const BRIEF_MAX_HAN = 40;
/** The description is cut to this before it leaves. */
export const BRIEF_SOURCE_MAX = 2000;
const NAME_MAX = 300;

export const BRIEF_SYSTEM_PROMPT = [
	"你为生命科学研究者的资源库写简介。根据给出的资源类型、名称和原始说明，用一句平实的中文说明它能帮研究者做什么。",
	`要求：只写一句，不超过 ${BRIEF_MAX_HAN} 个汉字；不加引号、编号或前缀；不用营销用语；`,
	"除专有名词、软件名或命令名外不用英文；只依据给出的信息，不编造功能；信息太少时就说清它是什么、从哪里来。",
	"只输出这一句话。",
].join("");

const KIND_LABEL: Record<BriefKind, string> = {
	skill: "技能（给助手的一份做事说明）",
	repo: "技能源（一组技能所在的仓库或网址）",
	mcp: "MCP 服务（给助手接入外部工具）",
	plugin: "Pi 插件（扩展助手能力的软件包）",
	tool: "工具（助手可调用的一个方法）",
};

export function briefKey(item: Pick<BriefInput, "kind" | "id">): string {
	return `${item.kind}:${item.id}`;
}

/** Outbound whitelist: kind label, name and description, scrubbed and cut. Bodies never leave. */
export function briefPrompt(item: BriefInput): string {
	return [
		`类型：${KIND_LABEL[item.kind]}`,
		`名称：${scrub(item.name, NAME_MAX)}`,
		`原始说明：${scrub(item.description, BRIEF_SOURCE_MAX) || "（无）"}`,
	].join("\n");
}

/** Kinds whose description is the resource's own text; for the rest it is only an address or manifest note. */
const AUTHORED: ReadonlySet<BriefKind> = new Set(["skill", "tool"]);

/** A model brief goes stale when kind, name or (for authored kinds) the description changes. */
export function briefFingerprint(item: BriefInput): string {
	const description = AUTHORED.has(item.kind) ? item.description : "";
	return fingerprintOf([`${item.kind}\n${item.name}\n${description}`]);
}

const WRAPPED = /^["“「『'‘](.*)["”」』'’]$/su;
const HAN = /\p{Script=Han}/gu;

/** Model output → brief; anything but one short Chinese line (multi-line, too long, list, heading) is null. */
export function acceptBrief(raw: string): string | null {
	const text = raw.trim().replace(WRAPPED, "$1").trim();
	if (!text || /[\r\n]/.test(text) || /^[#>*-]/.test(text)) return null;
	if (text.length > BRIEF_MAX) return null;
	const han = text.match(HAN)?.length ?? 0;
	return han >= 2 && han <= BRIEF_MAX_HAN ? text : null;
}
