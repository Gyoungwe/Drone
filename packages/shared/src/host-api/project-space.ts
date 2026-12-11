import { type Static, Type } from "typebox";
import { CwdSchema } from "./common-schemas";
import { type ClientOf, defineDomain } from "./define";

/**
 * 课题元数据：存进项目目录 `<cwd>/.pi/project-space.json`，跟着项目走（换电脑、同步盘都在）。
 * 只对已信任、且已登记进 Drone 项目名册的项目读写；不经过模型，也不注册成工具。
 */
export const PROJECT_DESCRIPTION_MAX = 500;
export const PROJECT_STAGE_MAX = 32;
export const PROJECT_BOT_IDS_MAX = 20;
export const PROJECT_GOAL_MAX = 600;
export const PROJECT_ITEMS_MAX = 50;
export const PROJECT_ALIASES_MAX = 10;
export const PROJECT_ITEM_TITLE_MAX = 160;
export const PROJECT_ITEM_DONE_MEANS_MAX = 300;
export const PROJECT_ITEM_NOTES_MAX = 500;

export const ProjectItemStatusSchema = Type.Union([
	Type.Literal("todo"),
	Type.Literal("in_progress"),
	Type.Literal("done"),
]);
export type ProjectItemStatus = Static<typeof ProjectItemStatusSchema>;

export const ProjectSpaceItemSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9_-]{1,64}$" }),
		title: Type.String({ minLength: 1, maxLength: PROJECT_ITEM_TITLE_MAX }),
		status: ProjectItemStatusSchema,
		doneMeans: Type.Optional(Type.String({ minLength: 1, maxLength: PROJECT_ITEM_DONE_MEANS_MAX })),
		notes: Type.Optional(Type.String({ minLength: 1, maxLength: PROJECT_ITEM_NOTES_MAX })),
		updatedAt: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type ProjectSpaceItem = Static<typeof ProjectSpaceItemSchema>;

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
const GoalSchema = Type.String({ minLength: 1, maxLength: PROJECT_GOAL_MAX });

export const ProjectMetaSchema = Type.Object(
	{
		description: Type.Optional(DescriptionSchema),
		stage: Type.Optional(StageSchema),
		defaultHost: Type.Optional(HostIdSchema),
		botIds: Type.Optional(
			Type.Array(BotIdSchema, { minItems: 1, maxItems: PROJECT_BOT_IDS_MAX, uniqueItems: true }),
		),
		goal: Type.Optional(GoalSchema),
		aliases: Type.Optional(
			Type.Array(CwdSchema, { minItems: 1, maxItems: PROJECT_ALIASES_MAX, uniqueItems: true }),
		),
		items: Type.Optional(Type.Array(ProjectSpaceItemSchema, { minItems: 1, maxItems: PROJECT_ITEMS_MAX })),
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
		goal: Type.Optional(Type.String({ maxLength: PROJECT_GOAL_MAX })),
		aliases: Type.Optional(Type.Array(CwdSchema, { maxItems: PROJECT_ALIASES_MAX })),
		items: Type.Optional(Type.Array(ProjectSpaceItemSchema, { maxItems: PROJECT_ITEMS_MAX })),
	},
	{ additionalProperties: false },
);
export type ProjectMetaPatch = Static<typeof ProjectMetaPatchSchema>;

/** 项目名册：用户添加进 Drone 的项目（realpath 后去重，按添加先后；旧名册导入的条目保留原写法）。 */
export const ProjectRosterStateSchema = Type.Object(
	{ projects: Type.Array(CwdSchema), legacyImported: Type.Boolean() },
	{ additionalProperties: false },
);
export type ProjectRosterState = Static<typeof ProjectRosterStateSchema>;

/** 项目根目录 AGENTS.md（课题研究口径，每次会话都会读进上下文）：读写上限 64 KB（按 UTF-8 字节）。 */
export const PROJECT_AGENTS_MAX_BYTES = 64 * 1024;

/** 读到的 AGENTS.md：未信任时不读盘（exists=false、text 为空）；超出上限时 tooLarge=true、text 为空。 */
export const ProjectAgentsFileSchema = Type.Object(
	{
		trusted: Type.Boolean(),
		exists: Type.Boolean(),
		tooLarge: Type.Boolean(),
		text: Type.String({ maxLength: PROJECT_AGENTS_MAX_BYTES }),
	},
	{ additionalProperties: false },
);
export type ProjectAgentsFile = Static<typeof ProjectAgentsFileSchema>;

/** 项目空间目录迁移只读预检结果（桌面独占）。 */
export const ProjectMigrationPreviewSchema = Type.Object(
	{
		sourceRoot: Type.String(),
		targetRoot: Type.String(),
		canMigrate: Type.Boolean(),
		blockingReasons: Type.Array(Type.String()),
		targetTrusted: Type.Boolean(),
		sessionCount: Type.Integer({ minimum: 0 }),
		busySessionCount: Type.Integer({ minimum: 0 }),
		hasProjectMeta: Type.Boolean(),
		targetHasProjectMeta: Type.Boolean(),
		hasAgentsFile: Type.Boolean(),
		targetHasAgentsFile: Type.Boolean(),
		memoryFileCount: Type.Integer({ minimum: 0 }),
		observationCount: Type.Integer({ minimum: 0 }),
		hasWorkspacePrefs: Type.Boolean(),
		movableEntryCount: Type.Integer({ minimum: 0 }),
		fileCollisionNames: Type.Array(Type.String(), { maxItems: 20 }),
		fileCollisionCount: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type ProjectMigrationPreview = Static<typeof ProjectMigrationPreviewSchema>;

export const ProjectMigrationInputSchema = Type.Object(
	{
		sourceCwd: CwdSchema,
		targetCwd: CwdSchema,
		moveFiles: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export type ProjectMigrationInput = Static<typeof ProjectMigrationInputSchema>;

export const ProjectMigrationResultSchema = Type.Object(
	{
		sourceRoot: CwdSchema,
		targetRoot: CwdSchema,
		migratedSessions: Type.Integer({ minimum: 0 }),
		failedSessions: Type.Array(
			Type.Object(
				{
					sessionId: Type.String({ minLength: 1 }),
					error: Type.String(),
				},
				{ additionalProperties: false },
			),
		),
		migratedMeta: Type.Boolean(),
		skippedMetaConflict: Type.Boolean(),
		migratedAgents: Type.Boolean(),
		skippedAgentsConflict: Type.Boolean(),
		migratedMemoryFiles: Type.Integer({ minimum: 0 }),
		migratedObservations: Type.Integer({ minimum: 0 }),
		migratedWorkspacePrefs: Type.Boolean(),
		movedEntries: Type.Integer({ minimum: 0 }),
		removedSourceFromRoster: Type.Boolean(),
	},
	{ additionalProperties: false },
);
export type ProjectMigrationResult = Static<typeof ProjectMigrationResultSchema>;

export const ProjectSpaceContract = defineDomain("projectSpace", {
	methods: {
		/** 名册现状；legacyImported=false 表示渲染端旧名册还没导入。 */
		listProjects: { args: Type.Tuple([]), result: ProjectRosterStateSchema, access: "desktop" },
		/** 登记已存在的文件夹，返回名册里的这一项（新登记为 realpath，已登记过为原条目）；日常空间拒绝。不做信任确认（调用方照旧先问信任）。 */
		addProject: {
			args: Type.Tuple([CwdSchema]),
			result: Type.Object(
				{ root: CwdSchema, roster: ProjectRosterStateSchema },
				{ additionalProperties: false },
			),
			access: "desktop",
		},
		/** 只从名册删掉，不删文件、不改信任。 */
		removeProject: { args: Type.Tuple([CwdSchema]), result: ProjectRosterStateSchema, access: "desktop" },
		/** 一次性导入渲染端 localStorage 旧名册并打完成标记（回读核对后返回）；已导入则不再导入。 */
		importLegacyProjects: {
			args: Type.Tuple([Type.Array(CwdSchema, { maxItems: 1000 })]),
			result: ProjectRosterStateSchema,
			access: "desktop",
		},
		/** 只读：文件不存在、项目未信任或未登记（含家目录、系统目录、日常空间）时返回 {}；文件损坏时报错。 */
		getProjectMeta: { args: Type.Tuple([CwdSchema]), result: ProjectMetaSchema, access: "desktop" },
		/** 写入并回读：未信任、路径逃逸、主机不在名册、超出限制一律拒绝。返回写后的元数据。 */
		setProjectMeta: {
			args: Type.Tuple([CwdSchema, ProjectMetaPatchSchema]),
			result: ProjectMetaSchema,
			access: "desktop",
		},
		/** 读 `<项目>/AGENTS.md`：只限已登记项目（家目录、系统目录、日常空间、越界路径报错）；未信任不读盘。 */
		readProjectAgents: { args: Type.Tuple([CwdSchema]), result: ProjectAgentsFileSchema, access: "desktop" },
		/** 原子写 `<项目>/AGENTS.md` 并回读：须已登记、已信任，≤64 KB，文件不许是符号链接。 */
		writeProjectAgents: {
			args: Type.Tuple([CwdSchema, Type.String({ maxLength: PROJECT_AGENTS_MAX_BYTES })]),
			result: ProjectAgentsFileSchema,
			access: "desktop",
		},
		/** 只读预检项目空间目录迁移：校验路径安全、运行中会话、元数据/记忆/文件冲突。 */
		previewProjectMigration: {
			args: Type.Tuple([CwdSchema, CwdSchema]),
			result: ProjectMigrationPreviewSchema,
			access: "desktop",
		},
		/** 执行项目空间目录迁移（桌面独占）：会话、课题元数据、AGENTS.md、记忆、权限记忆与可选普通文件。 */
		migrateProjectDirectory: {
			args: Type.Tuple([ProjectMigrationInputSchema]),
			result: ProjectMigrationResultSchema,
			access: "desktop",
		},
	},
});

export type ProjectSpaceApi = ClientOf<typeof ProjectSpaceContract>;
