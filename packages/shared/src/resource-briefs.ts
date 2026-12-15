/**
 * 资源简介薄层：进入宿主库的每个资源（技能、技能源、MCP、Pi 插件、未登记中文名的工具）配一句中文简介。
 * 键 = `${kind}:${id}`。
 */
export const RESOURCE_BRIEF_KINDS = ["skill", "repo", "mcp", "plugin", "tool"] as const;
export type ResourceBriefKind = (typeof RESOURCE_BRIEF_KINDS)[number];

/** 每次 generateResourceBriefs 最多处理几条（逐条调用轻量摘要模型）。 */
export const RESOURCE_BRIEF_BATCH = 6;
/** 原始说明送去生成前截到的长度。 */
export const RESOURCE_BRIEF_SOURCE_MAX = 2000;
/** 简介最长字数（用户手改也按这个上限）。 */
export const RESOURCE_BRIEF_MAX = 60;

export interface ResourceBriefInput {
	kind: ResourceBriefKind;
	id: string;
	name: string;
	/** 资源自带的原始说明（可为空）；改变后旧简介视为过期。 */
	description: string;
}

export interface ResourceBriefView {
	zh: string;
	source: "model" | "user";
	/** 模型写的简介在原始说明变了之后为 false；用户写的永远为 true。 */
	fresh: boolean;
	updatedAt: number;
}

/** 一条的生成结果：成功带 brief，失败带 error（brief-rejected = 模型输出不像一句中文简介）。 */
export interface ResourceBriefResult {
	key: string;
	brief?: ResourceBriefView;
	error?: string;
}

/** unavailable = 没有设置轻量摘要模型，不生成（界面保留原文）。 */
export type ResourceBriefGeneration =
	| { status: "unavailable" }
	| { status: "ok"; results: ResourceBriefResult[] };

/** 简介键。 */
export const resourceBriefKey = (input: Pick<ResourceBriefInput, "kind" | "id">): string =>
	`${input.kind}:${input.id}`;
