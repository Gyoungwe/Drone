import { type Static, Type } from "typebox";
import { type ClientOf, defineDomain } from "./define";

/**
 * 资源简介薄层：进入宿主库的每个资源（技能、技能源、MCP、Pi 插件、未登记中文名的工具）配一句中文简介。
 * 键 = `${kind}:${id}`（与「技能与连接」页的行 id 相同）。
 */
export const RESOURCE_BRIEF_KINDS = ["skill", "repo", "mcp", "plugin", "tool"] as const;
export type ResourceBriefKind = (typeof RESOURCE_BRIEF_KINDS)[number];

/** 每次 generateResourceBriefs 最多处理几条（逐条调用轻量摘要模型）。 */
export const RESOURCE_BRIEF_BATCH = 6;
/** 原始说明送去生成前截到的长度。 */
export const RESOURCE_BRIEF_SOURCE_MAX = 2000;
/** 简介最长字数（用户手改也按这个上限）。 */
export const RESOURCE_BRIEF_MAX = 60;

const KindSchema = Type.Union([
	Type.Literal("skill"),
	Type.Literal("repo"),
	Type.Literal("mcp"),
	Type.Literal("plugin"),
	Type.Literal("tool"),
]);
const KeySchema = Type.String({ minLength: 3, maxLength: 1200, pattern: "^(skill|repo|mcp|plugin|tool):.+" });

export const ResourceBriefInputSchema = Type.Object(
	{
		kind: KindSchema,
		id: Type.String({ minLength: 1, maxLength: 1000 }),
		name: Type.String({ minLength: 1, maxLength: 300 }),
		/** 资源自带的原始说明（可为空）；改变后旧简介视为过期。 */
		description: Type.String({ maxLength: RESOURCE_BRIEF_SOURCE_MAX }),
	},
	{ additionalProperties: false },
);
export type ResourceBriefInput = Static<typeof ResourceBriefInputSchema>;

export const ResourceBriefViewSchema = Type.Object(
	{
		zh: Type.String({ minLength: 1, maxLength: RESOURCE_BRIEF_MAX }),
		source: Type.Union([Type.Literal("model"), Type.Literal("user")]),
		/** 模型写的简介在原始说明变了之后为 false；用户写的永远为 true。 */
		fresh: Type.Boolean(),
		updatedAt: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type ResourceBriefView = Static<typeof ResourceBriefViewSchema>;

const ResultSchema = Type.Object(
	{
		key: Type.String(),
		brief: Type.Optional(ResourceBriefViewSchema),
		error: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
/** 一条的生成结果：成功带 brief，失败带 error（brief-rejected = 模型输出不像一句中文简介）。 */
export type ResourceBriefResult = Static<typeof ResultSchema>;

/** unavailable = 没有设置轻量摘要模型，不生成（界面保留原文）。 */
export const ResourceBriefGenerationSchema = Type.Union([
	Type.Object({ status: Type.Literal("unavailable") }, { additionalProperties: false }),
	Type.Object(
		{ status: Type.Literal("ok"), results: Type.Array(ResultSchema) },
		{ additionalProperties: false },
	),
]);
export type ResourceBriefGeneration = Static<typeof ResourceBriefGenerationSchema>;

const Inputs = (maxItems: number) => Type.Array(ResourceBriefInputSchema, { maxItems });
const BriefMap = Type.Record(Type.String(), ResourceBriefViewSchema);

export const ResourceBriefsContract = defineDomain("resourceBriefs", {
	methods: {
		/** 读已有简介（不调用模型）；只返回有记录的键。 */
		getResourceBriefs: {
			args: Type.Tuple([Inputs(2000)]),
			result: Type.Unsafe<Record<string, ResourceBriefView>>(BriefMap),
			access: "desktop",
		},
		/** 给缺简介或已过期的逐条生成（一次最多 RESOURCE_BRIEF_BATCH 条）；用户写的不覆盖。 */
		generateResourceBriefs: {
			args: Type.Tuple([Inputs(RESOURCE_BRIEF_BATCH)]),
			result: Type.Unsafe<ResourceBriefGeneration>(ResourceBriefGenerationSchema),
			access: "desktop",
		},
		/** 用户改写简介；空字符串 = 清掉，之后交回模型生成。返回改后的简介（清掉时为 null）。 */
		setResourceBrief: {
			args: Type.Tuple([KeySchema, Type.String({ maxLength: RESOURCE_BRIEF_MAX })]),
			result: Type.Union([ResourceBriefViewSchema, Type.Null()]),
			access: "desktop",
		},
	},
});

export type ResourceBriefsApi = ClientOf<typeof ResourceBriefsContract>;

/** 简介键：与「技能与连接」页的行 id 一致。 */
export const resourceBriefKey = (input: Pick<ResourceBriefInput, "kind" | "id">): string =>
	`${input.kind}:${input.id}`;
