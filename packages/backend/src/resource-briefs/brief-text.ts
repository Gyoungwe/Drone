import { createHash } from "node:crypto";
import { RESOURCE_BRIEF_MAX, type ResourceBriefInput, type ResourceBriefKind } from "@drone/shared";

/** 简介最多几个汉字。 */
export const BRIEF_MAX_HAN = 40;

export const BRIEF_SYSTEM_PROMPT = [
	"你为生命科学研究者的资源库写简介。根据给出的资源类型、名称和原始说明，用一句平实的中文说明它能帮研究者做什么。",
	`要求：只写一句，不超过 ${BRIEF_MAX_HAN} 个汉字；不加引号、编号或前缀；不用营销用语；`,
	"除专有名词、软件名或命令名外不用英文；只依据给出的信息，不编造功能；信息太少时就说清它是什么、从哪里来。",
	"只输出这一句话。",
].join("");

const KIND_LABEL: Record<ResourceBriefKind, string> = {
	skill: "技能（给助手的一份做事说明）",
	repo: "技能源（一组技能所在的仓库或网址）",
	mcp: "MCP 服务（给助手接入外部工具）",
	plugin: "Pi 插件（扩展助手能力的软件包）",
	tool: "工具（助手可调用的一个方法）",
};

export function briefPrompt(item: ResourceBriefInput): string {
	return [
		`类型：${KIND_LABEL[item.kind]}`,
		`名称：${item.name}`,
		`原始说明：${item.description.trim() || "（无）"}`,
	].join("\n");
}

/** 说明本身就是资源自带文字的类型；其余（技能源、MCP、插件）的说明只是地址或安装清单里的补充信息。 */
const AUTHORED: ReadonlySet<ResourceBriefKind> = new Set(["skill", "tool"]);

/**
 * 原始说明的摘要：类型、名称或资源自带的说明变了，模型写的旧简介就算过期。
 * 技能源、MCP、插件只看类型与名称——安装时拿到的清单说明与之后列表里的地址不同，不应因此重写。
 */
export function briefFingerprint(item: ResourceBriefInput): string {
	const description = AUTHORED.has(item.kind) ? item.description : "";
	return createHash("sha256").update(`${item.kind}\n${item.name}\n${description}`).digest("hex").slice(0, 16);
}

const WRAPPED = /^["“「『'‘](.*)["”」』'’]$/su;
const HAN = /\p{Script=Han}/gu;

/** 模型输出 → 简介；不是一行中文短句（多行、过长、没有汉字、像列表或标题）就拒收，返回 null。 */
export function acceptBrief(raw: string): string | null {
	const text = raw.trim().replace(WRAPPED, "$1").trim();
	if (!text || /[\r\n]/.test(text) || /^[#>*-]/.test(text)) return null;
	if (text.length > RESOURCE_BRIEF_MAX) return null;
	const han = text.match(HAN)?.length ?? 0;
	return han >= 2 && han <= BRIEF_MAX_HAN ? text : null;
}
