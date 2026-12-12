import { scrubText as scrub } from "@gyoungwe/drone-contracts";
import { fingerprintOf } from "../router/fingerprint.ts";

/**
 * D3 one-line Chinese briefs, moved from the host's `backend/src/resource-briefs/brief-text.ts` (same prompt,
 * keys, fingerprints and acceptance rules, so the host's existing brief file carries over unchanged).
 */
const BRIEF_KINDS = ["skill", "repo", "mcp", "plugin", "tool"] as const;
type BriefKind = (typeof BRIEF_KINDS)[number];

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
const BRIEF_MAX_HAN = 40;
/** The description is cut to this before it leaves. */
const BRIEF_SOURCE_MAX = 2000;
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
const LINE_PREFIX = /^(?:[#>*•\-–—]+|\d+[.)、])\s*/u;
const TRAILING_FRAGMENT = /[,，、；;:：([（\-—–]+$/u;
const HAN = /\p{Script=Han}/gu;
const SINGLE_HAN = /\p{Script=Han}/u;

function cleanCandidateLine(line: string): string {
	return line
		.trim()
		.replace(WRAPPED, "$1")
		.trim()
		.replace(LINE_PREFIX, "")
		.replace(WRAPPED, "$1")
		.replaceAll(/\s+/g, " ")
		.trim();
}

function trimBriefToBudget(text: string): string {
	let out = "";
	let hanCount = 0;
	for (const ch of text) {
		const nextHan = hanCount + (SINGLE_HAN.test(ch) ? 1 : 0);
		if (out.length + ch.length > BRIEF_MAX || nextHan > BRIEF_MAX_HAN) break;
		out += ch;
		hanCount = nextHan;
	}
	if (out.length < text.length) {
		const punctIdx = Math.max(out.lastIndexOf("。"), out.lastIndexOf("；"), out.lastIndexOf("，"));
		if (punctIdx >= 8) out = out.slice(0, punctIdx + (out[punctIdx] === "。" ? 1 : 0));
	}
	return out.replace(TRAILING_FRAGMENT, "").trim();
}

/**
 * Model output → one-line Chinese brief.
 * Gently cleans quotes, list/heading prefixes, multi-line chatter, and slight over-length
 * so valid model summaries persist cleanly instead of looping as `brief-rejected`.
 */
export function acceptBrief(raw: string): string | null {
	const lines = raw.split(/\r?\n/u).map(cleanCandidateLine).filter(Boolean);
	const candidate = lines.find((line) => (line.match(HAN)?.length ?? 0) >= 2);
	if (!candidate) return null;
	const fitted =
		candidate.length > BRIEF_MAX || (candidate.match(HAN)?.length ?? 0) > BRIEF_MAX_HAN
			? trimBriefToBudget(candidate)
			: candidate;
	const han = fitted.match(HAN)?.length ?? 0;
	return fitted && !/[\r\n]/.test(fitted) && fitted.length <= BRIEF_MAX && han >= 2 && han <= BRIEF_MAX_HAN
		? fitted
		: null;
}
