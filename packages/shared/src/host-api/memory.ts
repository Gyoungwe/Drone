import { type Static, Type } from "typebox";
import { defineDomain } from "./define";

/** 本项目观察记忆状态：开关、条数、最近一次注入新会话的条数。 */
export const MemoryProjectStatusSchema = Type.Object(
	{
		enabled: Type.Boolean(),
		count: Type.Integer({ minimum: 0 }),
		lastLoaded: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type MemoryProjectStatus = Static<typeof MemoryProjectStatusSchema>;

const status = Type.Unsafe<MemoryProjectStatus>(MemoryProjectStatusSchema);

/** 一条观察记忆（设置里的列表项）。 */
export const MemoryListItemSchema = Type.Object(
	{
		id: Type.Integer({ minimum: 1 }),
		kind: Type.String(),
		title: Type.String(),
		body: Type.String(),
		createdAt: Type.Integer({ minimum: 0 }),
		sessionId: Type.Optional(Type.String()),
		/** 已沉淀到知识库的笔记路径。 */
		promotedTo: Type.Optional(Type.Union([Type.String(), Type.Null()])),
		/** T661：作者（`bot:<id>` / `user` / `system`）；null = 早期记录。 */
		author: Type.Optional(Type.Union([Type.String(), Type.Null()])),
		claim: Type.Optional(Type.Union([Type.Literal("fact"), Type.Literal("judgment"), Type.Null()])),
		layer: Type.Optional(Type.Union([Type.Literal("project"), Type.Literal("global")])),
		externallyModified: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export type MemoryListItem = Static<typeof MemoryListItemSchema>;
const items = Type.Unsafe<MemoryListItem[]>(Type.Array(MemoryListItemSchema));

const LayerSchema = Type.Union([Type.Literal("project"), Type.Literal("global")]);
const ClaimSchema = Type.Union([Type.Literal("fact"), Type.Literal("judgment")]);

/** B4: structured provenance link (`@gyoungwe/pi-core@1.1.0`). */
export const MEMORY_SOURCE_KINDS = ["doi", "zotero", "wiki", "handoff", "artifact", "url", "note"] as const;
export const MemorySourceKindSchema = Type.Union([
	Type.Literal("doi"),
	Type.Literal("zotero"),
	Type.Literal("wiki"),
	Type.Literal("handoff"),
	Type.Literal("artifact"),
	Type.Literal("url"),
	Type.Literal("note"),
]);
export type MemorySourceKind = Static<typeof MemorySourceKindSchema>;

export const MemorySourceSchema = Type.Object(
	{
		kind: MemorySourceKindSchema,
		ref: Type.String({ minLength: 1, maxLength: 500 }),
		label: Type.Optional(Type.String({ maxLength: 200 })),
	},
	{ additionalProperties: false },
);
export type MemorySource = Static<typeof MemorySourceSchema>;

export const MemorySourceQuerySchema = Type.Object(
	{
		kind: Type.Optional(MemorySourceKindSchema),
		ref: Type.String({ minLength: 1, maxLength: 500 }),
	},
	{ additionalProperties: false },
);
export type MemorySourceQuery = Static<typeof MemorySourceQuerySchema>;

/** 记忆页里一条条目的引用：文件型（.pi/memory 或全局目录里的文件名）或观察（m: 编号）。 */
export const MemoryEntryRefSchema = Type.Union([
	Type.Object(
		{ layer: LayerSchema, kind: Type.Literal("file"), file: Type.String({ minLength: 1, maxLength: 200 }) },
		{ additionalProperties: false },
	),
	Type.Object(
		{ layer: LayerSchema, kind: Type.Literal("observation"), id: Type.Integer({ minimum: 1 }) },
		{ additionalProperties: false },
	),
]);
export type MemoryEntryRef = Static<typeof MemoryEntryRefSchema>;

/**
 * 记忆页的一条（T661）：谁记的、事实还是判断、哪一层、是否早期记录、是否被外部改过、是否被用户改过。
 * 早期记录（迁移前写入、没有作者与类型）审核时当待核对的判断：reviewAs = "judgment"。
 */
export const MemoryEntryViewSchema = Type.Object(
	{
		ref: MemoryEntryRefSchema,
		layer: LayerSchema,
		kind: Type.Union([Type.Literal("file"), Type.Literal("observation")]),
		title: Type.String(),
		description: Type.String(),
		body: Type.String(),
		/** 文件型：user / feedback / project / reference；观察：prompt / change / command / error / summary / note。 */
		type: Type.String(),
		author: Type.Union([Type.String(), Type.Null()]),
		authorKind: Type.Union([
			Type.Literal("bot"),
			Type.Literal("user"),
			Type.Literal("system"),
			Type.Literal("legacy"),
		]),
		botId: Type.Optional(Type.String()),
		claim: Type.Union([ClaimSchema, Type.Null()]),
		legacy: Type.Boolean(),
		reviewAs: ClaimSchema,
		externallyModified: Type.Boolean(),
		userEdited: Type.Boolean(),
		/** 观察：写入时间。文件型（T669）：最近一次「新建」改动记录的时间；没有记录就不给。 */
		createdAt: Type.Optional(Type.Integer({ minimum: 0 })),
		/** 文件型（T669）：最近一次改动记录（删除除外）的时间；没有记录就不给。 */
		updatedAt: Type.Optional(Type.Integer({ minimum: 0 })),
		sessionId: Type.Optional(Type.String()),
		promotedTo: Type.Optional(Type.Union([Type.String(), Type.Null()])),
		sources: Type.Optional(Type.Array(MemorySourceSchema)),
	},
	{ additionalProperties: false },
);
export type MemoryEntryView = Static<typeof MemoryEntryViewSchema>;

/** 两层的条目：没打开项目（或在日常空间）时 project 为 null，只有全局层。 */
export const MemoryEntriesSchema = Type.Object(
	{
		projectAvailable: Type.Boolean(),
		project: Type.Union([Type.Array(MemoryEntryViewSchema), Type.Null()]),
		global: Type.Array(MemoryEntryViewSchema),
	},
	{ additionalProperties: false },
);
export type MemoryEntries = Static<typeof MemoryEntriesSchema>;

/** 用户自己记一条（作者 = 用户）。kind = file 写成文件型条目，note 写成观察。 */
export const MemoryCreateInputSchema = Type.Object(
	{
		layer: LayerSchema,
		kind: Type.Union([Type.Literal("file"), Type.Literal("note")]),
		title: Type.String({ minLength: 1, maxLength: 160 }),
		description: Type.Optional(Type.String({ maxLength: 200 })),
		body: Type.String({ maxLength: 20000 }),
		claim: ClaimSchema,
		type: Type.Optional(
			Type.Union([
				Type.Literal("user"),
				Type.Literal("feedback"),
				Type.Literal("project"),
				Type.Literal("reference"),
			]),
		),
		sources: Type.Optional(Type.Array(MemorySourceSchema, { maxItems: 16 })),
	},
	{ additionalProperties: false },
);
export type MemoryCreateInput = Static<typeof MemoryCreateInputSchema>;

/** 用户编辑：只给要改的字段；作者不变（改动记录里记下是用户改的）。 */
export const MemoryEditPatchSchema = Type.Object(
	{
		title: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
		description: Type.Optional(Type.String({ maxLength: 200 })),
		body: Type.Optional(Type.String({ maxLength: 20000 })),
		claim: Type.Optional(ClaimSchema),
		sources: Type.Optional(Type.Array(MemorySourceSchema, { maxItems: 16 })),
	},
	{ additionalProperties: false },
);
export type MemoryEditPatch = Static<typeof MemoryEditPatchSchema>;

const cwdArg = Type.Union([Type.String(), Type.Null()]);
const revisionResult = Type.Object(
	{ revisionId: Type.Optional(Type.Integer({ minimum: 1 })) },
	{ additionalProperties: false },
);

/** 撤销目标：文件型条目的改动编号属于 pi-core 那一层的记录，观察的属于宿主记录。 */
export const MemoryUndoTargetSchema = Type.Union([
	Type.Object(
		{ kind: Type.Literal("file"), layer: LayerSchema, revisionId: Type.Integer({ minimum: 1 }) },
		{ additionalProperties: false },
	),
	Type.Object(
		{ kind: Type.Literal("observation"), revisionId: Type.Integer({ minimum: 1 }) },
		{ additionalProperties: false },
	),
]);
export type MemoryUndoTarget = Static<typeof MemoryUndoTargetSchema>;

/** 观察记忆 Host API（按项目目录）：读状态、开关捕获与注入、清空、列表、删除、提升；加记忆栏的条目读写。 */
export const MemoryContract = defineDomain("memory", {
	methods: {
		getStatus: { args: Type.Tuple([Type.String()]), result: status, access: "desktop" },
		setEnabled: { args: Type.Tuple([Type.String(), Type.Boolean()]), result: status, access: "desktop" },
		clear: { args: Type.Tuple([Type.String()]), result: status, access: "desktop" },
		/** 最近的观察（最多 50 条）。 */
		list: { args: Type.Tuple([Type.String()]), result: items, access: "desktop" },
		/** 删除一条观察。 */
		remove: { args: Type.Tuple([Type.String(), Type.Integer()]), result: status, access: "desktop" },
		/** 提升为项目记忆：写入 <cwd>/.pi/memory/（可进 git 审阅），并从观察记忆移除以免重复注入。 */
		promote: { args: Type.Tuple([Type.String(), Type.Integer()]), result: status, access: "desktop" },
		/** T661：两层的全部条目（文件型与观察）。cwd 为 null 或日常空间时只有全局层。 */
		entries: {
			args: Type.Tuple([cwdArg]),
			result: Type.Unsafe<MemoryEntries>(MemoryEntriesSchema),
			access: "desktop",
		},
		/** 用户自己记一条（作者 = 用户）。只认主窗口主框架。 */
		create: {
			args: Type.Tuple([cwdArg, MemoryCreateInputSchema]),
			result: Type.Object(
				{ ref: MemoryEntryRefSchema, revisionId: Type.Optional(Type.Integer({ minimum: 1 })) },
				{ additionalProperties: false },
			),
			access: "desktop",
		},
		/** 用户编辑任何一条（作者不变）。只认主窗口主框架。 */
		edit: {
			args: Type.Tuple([cwdArg, MemoryEntryRefSchema, MemoryEditPatchSchema]),
			result: revisionResult,
			access: "desktop",
		},
		/** 用户删除任何一条（含系统自动记录）。只认主窗口主框架。 */
		delete: {
			args: Type.Tuple([cwdArg, MemoryEntryRefSchema]),
			result: Type.Object(
				{ removed: Type.Boolean(), revisionId: Type.Optional(Type.Integer({ minimum: 1 })) },
				{ additionalProperties: false },
			),
			access: "desktop",
		},
		/** 撤销一条改动（文件型走 pi-core 改动记录，观察走宿主记录）；不能撤销的抛错。只认主窗口主框架。 */
		undo: {
			args: Type.Tuple([cwdArg, MemoryUndoTargetSchema]),
			result: revisionResult,
			access: "desktop",
		},
		/** 清空本项目观察记忆：不可撤销，必须带 { confirm: true }（二次确认是界面的事）。只认主窗口主框架。 */
		clearProject: {
			args: Type.Tuple([
				Type.String(),
				Type.Object({ confirm: Type.Literal(true) }, { additionalProperties: false }),
			]),
			result: Type.Object(
				{ cleared: Type.Integer({ minimum: 0 }), revisionId: Type.Optional(Type.Integer({ minimum: 1 })) },
				{ additionalProperties: false },
			),
			access: "desktop",
		},
		/** B4：按来源引用反向查找关联的记忆条目（项目层 + 全局层）。 */
		findBySource: {
			args: Type.Tuple([cwdArg, MemorySourceQuerySchema]),
			result: Type.Array(MemoryEntryViewSchema),
			access: "desktop",
		},
	},
});

/** 记忆错误文本的前缀码（`<码>: <说明>`）。界面按前缀认，后端抛错时用这里的常量。 */
export const MEMORY_ERROR_CODES = {
	notYours: "memory-not-yours",
	undoUserOnly: "memory-undo-user-only",
	revisionNotFound: "memory-revision-not-found",
	notUndoable: "memory-not-undoable",
	changedSince: "memory-changed-since",
	clearUserOnly: "memory-clear-user-only",
	clearNeedsConfirm: "memory-clear-needs-confirm",
	projectLayerUnavailable: "project-layer-unavailable",
	globalLayerUnavailable: "global-layer-unavailable",
} as const;
export type MemoryErrorCode = (typeof MEMORY_ERROR_CODES)[keyof typeof MEMORY_ERROR_CODES];

/** 改动类方法（只认主窗口主框架，同 bots 领域的做法）。 */
export const MEMORY_USER_MUTATIONS = ["create", "edit", "delete", "undo", "clearProject"] as const;

export interface MemoryApi {
	/** 清空项目观察记忆。 */
	memoryClear(cwd: string): Promise<MemoryProjectStatus>;
	/** 两层的全部记忆条目（T661）。 */
	memoryEntries(cwd: string | null): Promise<MemoryEntries>;
	/** 用户自己记一条。 */
	memoryCreate(
		cwd: string | null,
		input: MemoryCreateInput,
	): Promise<{ ref: MemoryEntryRef; revisionId?: number }>;
	/** 用户编辑任何一条。 */
	memoryEdit(
		cwd: string | null,
		ref: MemoryEntryRef,
		patch: MemoryEditPatch,
	): Promise<{ revisionId?: number }>;
	/** 用户删除任何一条。 */
	memoryDelete(cwd: string | null, ref: MemoryEntryRef): Promise<{ removed: boolean; revisionId?: number }>;
	/** 撤销一条改动。 */
	memoryUndo(cwd: string | null, target: MemoryUndoTarget): Promise<{ revisionId?: number }>;
	/** 清空本项目观察记忆（不可撤销，须 confirm: true）。 */
	memoryClearProject(
		cwd: string,
		options: { confirm: true },
	): Promise<{ cleared: number; revisionId?: number }>;
	/** B4：按来源引用反向查找记忆条目。 */
	memoryFindBySource(cwd: string | null, query: MemorySourceQuery): Promise<MemoryEntryView[]>;
}
