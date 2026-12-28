import { type Static, Type } from "typebox";

const CwdSchema = Type.String({ minLength: 1, maxLength: 4096 });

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

const HostIdSchema = Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9._:-]+$" });
const RemoteDirSchema = Type.String({ minLength: 1, maxLength: 1024 });
const RemoteBindingSourceSchema = Type.Union([Type.Literal("auto"), Type.Literal("manual")]);
const BotIdSchema = Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-z0-9][a-z0-9-]{0,63}$" });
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
		remoteDir: Type.Optional(RemoteDirSchema),
		remoteBindingSource: Type.Optional(RemoteBindingSourceSchema),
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

export const ProjectMetaPatchSchema = Type.Object(
	{
		description: Type.Optional(Type.String({ maxLength: PROJECT_DESCRIPTION_MAX })),
		stage: Type.Optional(Type.String({ maxLength: PROJECT_STAGE_MAX })),
		defaultHost: Type.Optional(Type.Union([Type.Literal(""), HostIdSchema])),
		remoteDir: Type.Optional(Type.Union([Type.Literal(""), RemoteDirSchema])),
		remoteBindingSource: Type.Optional(Type.Union([Type.Literal(""), RemoteBindingSourceSchema])),
		botIds: Type.Optional(Type.Array(BotIdSchema, { maxItems: PROJECT_BOT_IDS_MAX })),
		goal: Type.Optional(Type.String({ maxLength: PROJECT_GOAL_MAX })),
		aliases: Type.Optional(Type.Array(CwdSchema, { maxItems: PROJECT_ALIASES_MAX })),
		items: Type.Optional(Type.Array(ProjectSpaceItemSchema, { maxItems: PROJECT_ITEMS_MAX })),
	},
	{ additionalProperties: false },
);
export type ProjectMetaPatch = Static<typeof ProjectMetaPatchSchema>;

export interface ProjectRosterState {
	projects: string[];
	legacyImported: boolean;
}

/** 项目根目录 AGENTS.md（课题研究口径，每次会话都会读进上下文）：读写上限 64 KB（按 UTF-8 字节）。 */
export const PROJECT_AGENTS_MAX_BYTES = 64 * 1024;

export interface ProjectAgentsFile {
	trusted: boolean;
	exists: boolean;
	tooLarge: boolean;
	text: string;
}

export interface ProjectMigrationPreview {
	sourceRoot: string;
	targetRoot: string;
	canMigrate: boolean;
	blockingReasons: string[];
	targetTrusted: boolean;
	sessionCount: number;
	busySessionCount: number;
	hasProjectMeta: boolean;
	targetHasProjectMeta: boolean;
	hasAgentsFile: boolean;
	targetHasAgentsFile: boolean;
	memoryFileCount: number;
	observationCount: number;
	hasWorkspacePrefs: boolean;
	movableEntryCount: number;
	fileCollisionNames: string[];
	fileCollisionCount: number;
}

export interface ProjectMigrationInput {
	sourceCwd: string;
	targetCwd: string;
	moveFiles?: boolean;
}

export interface ProjectMigrationResult {
	sourceRoot: string;
	targetRoot: string;
	migratedSessions: number;
	failedSessions: Array<{ sessionId: string; error: string }>;
	migratedMeta: boolean;
	skippedMetaConflict: boolean;
	migratedAgents: boolean;
	skippedAgentsConflict: boolean;
	migratedMemoryFiles: number;
	migratedObservations: number;
	migratedWorkspacePrefs: boolean;
	movedEntries: number;
	removedSourceFromRoster: boolean;
}
