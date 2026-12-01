import { type Static, Type } from "typebox";

/**
 * 交接回报里的依据与候选（T676 从 handoffs.ts 拆出）。依据：回报的结论、意见与候选都靠它指向出处。
 * 候选：文献 bot、知识 bot 只读，想留下的研究笔记、Wiki 修改建议、要存进 Zotero 的条目只能作为候选
 * 放进回报，由主会话给用户看、用户同意后才写；采纳与否记进交接（整份记录由宿主签名）。
 */

/** 每种依据都带给人看的短语 label（「样本信息表 第 7 行」）；bot 没写时宿主按定位字段生成。 */
const label = Type.String({ minLength: 1, maxLength: 160 });

export const HandoffEvidenceSchema = Type.Union([
	Type.Object(
		{
			kind: Type.Literal("file"),
			label,
			/** 相对这次工作的工作目录（宿主只收工作目录或已授权根目录内的文件）。 */
			path: Type.String({ minLength: 1 }),
			line: Type.Optional(Type.Integer({ minimum: 1 })),
			column: Type.Optional(Type.Integer({ minimum: 1 })),
			sheet: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
			row: Type.Optional(Type.Integer({ minimum: 1 })),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("contract"),
			label,
			ref: Type.Object(
				{
					kind: Type.String({ minLength: 1, maxLength: 80 }),
					id: Type.String({ minLength: 1, maxLength: 200 }),
					revision: Type.Optional(Type.Integer({ minimum: 0 })),
					contentHash: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
				},
				{ additionalProperties: false },
			),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("check"),
			label,
			tool: Type.String({ minLength: 1, maxLength: 120 }),
			item: Type.String({ minLength: 1, maxLength: 200 }),
			outcome: Type.String({ minLength: 1, maxLength: 200 }),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{ kind: Type.Literal("receipt"), label, id: Type.String({ minLength: 1, maxLength: 200 }) },
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("output"),
			label,
			command: Type.String({ minLength: 1, maxLength: 1000 }),
			/** 节选：宿主截到 HANDOFF_EXCERPT_MAX 字符，truncated 标明是否截过。 */
			excerpt: Type.String({ minLength: 1 }),
			truncated: Type.Boolean(),
			/** 模型提交的完整节选（截断前）的 sha256。 */
			sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
		},
		{ additionalProperties: false },
	),
]);
export type HandoffEvidence = Static<typeof HandoffEvidenceSchema>;
/** 命令输出节选的保存上限（字符），超出截断并标 truncated。 */
export const HANDOFF_EXCERPT_MAX = 1000;

/** 候选的三种：研究笔记、Wiki 修改建议、要存进 Zotero 的条目。 */
export const HANDOFF_CANDIDATE_KINDS = ["research-note", "wiki-update", "zotero-item"] as const;
export type HandoffCandidateKind = (typeof HANDOFF_CANDIDATE_KINDS)[number];
/** 一份回报最多带几条候选；每条正文的上限（字符）。 */
export const HANDOFF_CANDIDATES_MAX = 20;
export const HANDOFF_CANDIDATE_BODY_MAX = 20_000;

/** Zotero 条目候选各字段的上限（T678；宿主采纳时只按这些字段组装 research_zotero_save 的参数）。 */
export const HANDOFF_ZOTERO_LIMITS = Object.freeze({
	title: 300,
	doi: 200,
	name: 100,
	creators: 50,
	tag: 60,
	tags: 20,
	url: 2048,
});
const zoteroText = (maxLength: number) => Type.String({ minLength: 1, maxLength });

/** Zotero 条目候选的结构化字段：标题、DOI、条目类型、作者、日期（年份）、URL、标签。 */
export const HandoffZoteroFieldsSchema = Type.Object(
	{
		title: zoteroText(HANDOFF_ZOTERO_LIMITS.title),
		doi: zoteroText(HANDOFF_ZOTERO_LIMITS.doi),
		item_type: Type.Optional(zoteroText(40)),
		creators: Type.Optional(
			Type.Array(
				Type.Object(
					{
						last_name: Type.Optional(zoteroText(HANDOFF_ZOTERO_LIMITS.name)),
						first_name: Type.Optional(zoteroText(HANDOFF_ZOTERO_LIMITS.name)),
						name: Type.Optional(zoteroText(HANDOFF_ZOTERO_LIMITS.name)),
					},
					{ additionalProperties: false },
				),
				{ maxItems: HANDOFF_ZOTERO_LIMITS.creators },
			),
		),
		date: Type.Optional(zoteroText(10)),
		url: Type.Optional(zoteroText(HANDOFF_ZOTERO_LIMITS.url)),
		tags: Type.Optional(
			Type.Array(zoteroText(HANDOFF_ZOTERO_LIMITS.tag), { maxItems: HANDOFF_ZOTERO_LIMITS.tags }),
		),
	},
	{ additionalProperties: false },
);
export type HandoffZoteroFields = Static<typeof HandoffZoteroFieldsSchema>;

/** 一条候选：标题、正文或修改内容、（Wiki 建议的）目标页面，以及至少一条来源依据。 */
export const HandoffCandidateSchema = Type.Object(
	{
		kind: Type.Union([
			Type.Literal("research-note"),
			Type.Literal("wiki-update"),
			Type.Literal("zotero-item"),
		]),
		title: Type.String({ minLength: 1, maxLength: 200 }),
		body: Type.String({ minLength: 1, maxLength: HANDOFF_CANDIDATE_BODY_MAX }),
		/** wiki-update：要改的页面或笔记；其余可缺。 */
		target: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
		/** zotero-item（T678 起必带）：宿主采纳时只用这些字段；T676 的自由文本旧候选没有它，不能存进 Zotero。 */
		zotero: Type.Optional(HandoffZoteroFieldsSchema),
		sources: Type.Array(HandoffEvidenceSchema, { minItems: 1 }),
	},
	{ additionalProperties: false },
);
export type HandoffCandidate = Static<typeof HandoffCandidateSchema>;

/**
 * 用户对一条候选的决定（主会话经宿主确认窗问过用户后由宿主记下）。只对提交时间为 submittedAt 的那份回报有效；
 * index 是那份回报里候选的序号（从 0 起）。
 */
export const HandoffAdoptionSchema = Type.Object(
	{
		index: Type.Integer({ minimum: 0, maximum: HANDOFF_CANDIDATES_MAX - 1 }),
		decision: Type.Union([Type.Literal("adopted"), Type.Literal("declined")]),
		submittedAt: Type.Number(),
		at: Type.Number(),
		/** 宿主写出的研究笔记：相对项目的路径（T678）。 */
		path: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
		/** 宿主写出的内容（笔记全文或发给 Zotero 的参数）的 sha256。 */
		sha256: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })),
		/** Zotero 回执里的条目编号。 */
		zoteroKey: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
	},
	{ additionalProperties: false },
);
export type HandoffAdoption = Static<typeof HandoffAdoptionSchema>;
