import { HANDOFF_ZOTERO_LIMITS, type HandoffZoteroFields } from "@drone/shared";

/**
 * Zotero 条目候选的结构化字段（T678）：bot 交回报时宿主逐字段校验（只收声明的字段，长度与字符集有上限），
 * 用户采纳时宿主只按这些字段组装 research_zotero_save（pi-research 主会话写工具）的参数。
 * 候选正文是自由文本，不进参数。
 */

/** 主会话里写 Zotero 的插件工具（仍由插件按每次写经宿主确认窗询问用户）。 */
export const ZOTERO_SAVE_TOOL = "research_zotero_save";

/** research_zotero_save 接受的条目类型（pi-research `ZOTERO_ITEM_SPECS`）。 */
const ITEM_TYPES: readonly string[] = [
	"journalArticle",
	"conferencePaper",
	"preprint",
	"dataset",
	"book",
	"bookSection",
	"thesis",
	"report",
	"webpage",
];
const FIELDS = new Set(["title", "doi", "item_type", "creators", "date", "url", "tags"]);
const CREATOR_FIELDS = new Set(["last_name", "first_name", "name"]);
/** 控制字符、格式字符（零宽、方向覆盖）、行与段分隔符一律不收。 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const DOI = /^10\.\d{4,9}\/[!-~]+$/u;
const DATE = /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/u;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function text(value: unknown, max: number, name: string): string {
	if (typeof value !== "string") throw new Error(`${name} must be a string`);
	const trimmed = value.trim();
	if (!trimmed) throw new Error(`${name} is empty`);
	if (trimmed.length > max) throw new Error(`${name} exceeds ${max} characters`);
	if (UNSAFE.test(trimmed)) throw new Error(`${name} contains control or invisible characters`);
	return trimmed;
}

function onlyKnown(value: Record<string, unknown>, known: ReadonlySet<string>, where: string): void {
	const extra = Object.keys(value).filter((key) => !known.has(key));
	if (extra.length) throw new Error(`${where} has undeclared field(s) ${extra.join(", ")}`);
}

function creatorsOf(value: unknown): NonNullable<HandoffZoteroFields["creators"]> {
	if (!Array.isArray(value)) throw new Error("creators must be an array");
	if (value.length > HANDOFF_ZOTERO_LIMITS.creators)
		throw new Error(`creators exceeds ${HANDOFF_ZOTERO_LIMITS.creators} entries`);
	return value.map((raw, index) => {
		const where = `creators[${index}]`;
		if (!isRecord(raw)) throw new Error(`${where} must be an object`);
		onlyKnown(raw, CREATOR_FIELDS, where);
		const out: Record<string, string> = {};
		for (const key of CREATOR_FIELDS)
			if (raw[key] !== undefined) out[key] = text(raw[key], HANDOFF_ZOTERO_LIMITS.name, `${where}.${key}`);
		if (!out.last_name && !out.name) throw new Error(`${where} needs last_name or name`);
		return out;
	});
}

function tagsOf(value: unknown): string[] {
	if (!Array.isArray(value)) throw new Error("tags must be an array");
	if (value.length > HANDOFF_ZOTERO_LIMITS.tags)
		throw new Error(`tags exceeds ${HANDOFF_ZOTERO_LIMITS.tags} entries`);
	return [...new Set(value.map((tag, index) => text(tag, HANDOFF_ZOTERO_LIMITS.tag, `tags[${index}]`)))];
}

function urlOf(value: unknown): string {
	const raw = text(value, HANDOFF_ZOTERO_LIMITS.url, "url");
	const url = URL.canParse(raw) ? new URL(raw) : undefined;
	if (!url || !["http:", "https:"].includes(url.protocol)) throw new Error("url must be an http(s) URL");
	if (url.username || url.password) throw new Error("url must not carry credentials");
	return raw;
}

function optional(input: Record<string, unknown>): Partial<HandoffZoteroFields> {
	const itemType = input.item_type === undefined ? undefined : text(input.item_type, 40, "item_type");
	if (itemType !== undefined && !ITEM_TYPES.includes(itemType))
		throw new Error(`item_type must be one of ${ITEM_TYPES.join(", ")}`);
	const date = input.date === undefined ? undefined : text(input.date, 10, "date");
	if (date !== undefined && !DATE.test(date)) throw new Error("date must be YYYY, YYYY-MM or YYYY-MM-DD");
	return {
		...(itemType ? { item_type: itemType } : {}),
		...(input.creators === undefined ? {} : { creators: creatorsOf(input.creators) }),
		...(date ? { date } : {}),
		...(input.url === undefined ? {} : { url: urlOf(input.url) }),
		...(input.tags === undefined ? {} : { tags: tagsOf(input.tags) }),
	};
}

/** 校验并规整一组 Zotero 字段；有未声明的字段、超长或字符不合规都抛错（原因回给 bot）。 */
export function zoteroFields(input: unknown): HandoffZoteroFields {
	if (!isRecord(input)) throw new Error("zotero fields must be an object");
	onlyKnown(input, FIELDS, "zotero");
	const title = text(input.title, HANDOFF_ZOTERO_LIMITS.title, "title");
	const doi = text(input.doi, HANDOFF_ZOTERO_LIMITS.doi, "doi");
	if (!DOI.test(doi)) throw new Error("doi must look like 10.1234/abc");
	return { title, doi, ...optional(input) };
}

/** 采纳时发给 research_zotero_save 的参数：只取声明的字段（再校验一遍），不读候选正文。 */
export function zoteroSaveParams(fields: HandoffZoteroFields): Record<string, unknown> {
	const checked = zoteroFields(fields);
	return {
		title: checked.title,
		doi: checked.doi,
		...(checked.item_type ? { item_type: checked.item_type } : {}),
		...(checked.creators?.length ? { creators: checked.creators.map((creator) => ({ ...creator })) } : {}),
		...(checked.date ? { date: checked.date } : {}),
		...(checked.url ? { url: checked.url } : {}),
		...(checked.tags?.length ? { tags: [...checked.tags] } : {}),
	};
}

/** 给人看的一行字段摘要（确认窗与列表用）。 */
export function describeZoteroFields(fields: HandoffZoteroFields): string {
	const creators = (fields.creators ?? []).map((creator) =>
		creator.last_name ? [creator.last_name, creator.first_name].filter(Boolean).join(", ") : creator.name,
	);
	return [
		`title=${fields.title}`,
		`doi=${fields.doi}`,
		...(fields.item_type ? [`type=${fields.item_type}`] : []),
		...(creators.length ? [`authors=${creators.join("; ")}`] : []),
		...(fields.date ? [`date=${fields.date}`] : []),
		...(fields.url ? [`url=${fields.url}`] : []),
		...(fields.tags?.length ? [`tags=${fields.tags.join(", ")}`] : []),
	].join(" | ");
}

/** research_zotero_save 的回执里算「已存进 Zotero」的状态（写成、已有同 DOI 条目、写了但读回没对上）。 */
const SAVED = new Set(["saved", "reused", "unverified"]);

/** 从 Zotero 写工具的结果里读出是否存进去了、条目编号，或没存进去的原因。 */
export function zoteroOutcome(outcome: {
	isError: boolean;
	result: { content: unknown[]; details?: unknown };
}): { saved: true; status: string; zoteroKey?: string } | { saved: false; reason: string } {
	const details = isRecord(outcome.result.details) ? outcome.result.details : {};
	const status = typeof details.status === "string" ? details.status : "";
	if (outcome.isError || !SAVED.has(status)) {
		const first = outcome.result.content[0];
		const message = isRecord(first) && typeof first.text === "string" ? first.text : "";
		const reason = (status || message || "no receipt").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
		return { saved: false, reason: `${outcome.isError ? "error: " : ""}${reason.slice(0, 200)}` };
	}
	const key = typeof details.zoteroKey === "string" ? details.zoteroKey : "";
	return { saved: true, status, ...(/^[A-Za-z0-9]{1,40}$/u.test(key) ? { zoteroKey: key } : {}) };
}
