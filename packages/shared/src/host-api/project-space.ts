import { type Static, Type } from "typebox";
import { type ClientOf, defineDomain } from "./define";

/**
 * 课题元数据：存进项目目录 `<cwd>/.pi/project-space.json`，跟着项目走（换电脑、同步盘都在）。
 * 只对已信任的项目读写；不经过模型，也不注册成工具。
 */
export const PROJECT_DESCRIPTION_MAX = 500;
export const PROJECT_STAGE_MAX = 32;
export const PROJECT_BOT_IDS_MAX = 20;

/** 与主机名册的 ComputeId 同形；后端另查名册里确有此主机。 */
const HostIdSchema = Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9._:-]+$" });
/** 与 bot 定义文件的 id 同形；只校验格式，不要求 bot 仍存在。 */
const BotIdSchema = Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
/** 阶段是一行短字：不含换行与控制字符（含 C1 的 NEL 与 Unicode 行/段分隔符）。 */
const StageSchema = Type.String({
	minLength: 1,
	maxLength: PROJECT_STAGE_MAX,
	pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+$",
});
const DescriptionSchema = Type.String({ minLength: 1, maxLength: PROJECT_DESCRIPTION_MAX });

export const ProjectMetaSchema = Type.Object(
	{
		description: Type.Optional(DescriptionSchema),
		stage: Type.Optional(StageSchema),
		defaultHost: Type.Optional(HostIdSchema),
		botIds: Type.Optional(
			Type.Array(BotIdSchema, { minItems: 1, maxItems: PROJECT_BOT_IDS_MAX, uniqueItems: true }),
		),
	},
	{ additionalProperties: false },
);
export type ProjectMeta = Static<typeof ProjectMetaSchema>;

/** 写入补丁：缺省 = 不动；空字符串 / 空数组 = 清掉该字段。字符串去首尾空白后存。 */
export const ProjectMetaPatchSchema = Type.Object(
	{
		description: Type.Optional(Type.String({ maxLength: PROJECT_DESCRIPTION_MAX })),
		stage: Type.Optional(Type.String({ maxLength: PROJECT_STAGE_MAX })),
		defaultHost: Type.Optional(Type.Union([Type.Literal(""), HostIdSchema])),
		botIds: Type.Optional(Type.Array(BotIdSchema, { maxItems: PROJECT_BOT_IDS_MAX })),
	},
	{ additionalProperties: false },
);
export type ProjectMetaPatch = Static<typeof ProjectMetaPatchSchema>;

const CwdSchema = Type.String({ minLength: 1, maxLength: 4096 });

export const ProjectSpaceContract = defineDomain("projectSpace", {
	methods: {
		/** 只读：文件不存在或项目未信任时返回 {}；文件损坏时报错。 */
		getProjectMeta: { args: Type.Tuple([CwdSchema]), result: ProjectMetaSchema, access: "desktop" },
		/** 写入并回读：未信任、路径逃逸、主机不在名册、超出限制一律拒绝。返回写后的元数据。 */
		setProjectMeta: {
			args: Type.Tuple([CwdSchema, ProjectMetaPatchSchema]),
			result: ProjectMetaSchema,
			access: "desktop",
		},
	},
});

export type ProjectSpaceApi = ClientOf<typeof ProjectSpaceContract>;
