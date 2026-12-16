import { type Static, Type } from "typebox";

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

const LayerSchema = Type.Union([Type.Literal("project"), Type.Literal("global")]);
const ClaimSchema = Type.Union([Type.Literal("fact"), Type.Literal("judgment")]);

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

export const MemoryEntryViewSchema = Type.Object(
	{
		ref: MemoryEntryRefSchema,
		layer: LayerSchema,
		kind: Type.Union([Type.Literal("file"), Type.Literal("observation")]),
		title: Type.String(),
		description: Type.String(),
		body: Type.String(),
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
		editedByUser: Type.Optional(Type.Boolean()),
		host: Type.Optional(Type.String({ maxLength: 64 })),
		createdAt: Type.Optional(Type.Integer({ minimum: 0 })),
		updatedAt: Type.Optional(Type.Integer({ minimum: 0 })),
		sessionId: Type.Optional(Type.String()),
		promotedTo: Type.Optional(Type.Union([Type.String(), Type.Null()])),
		sources: Type.Optional(Type.Array(MemorySourceSchema)),
	},
	{ additionalProperties: false },
);
export type MemoryEntryView = Static<typeof MemoryEntryViewSchema>;

export const MemoryEntriesSchema = Type.Object(
	{
		projectAvailable: Type.Boolean(),
		project: Type.Union([Type.Array(MemoryEntryViewSchema), Type.Null()]),
		global: Type.Array(MemoryEntryViewSchema),
	},
	{ additionalProperties: false },
);
export type MemoryEntries = Static<typeof MemoryEntriesSchema>;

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
		host: Type.Optional(Type.String({ maxLength: 64 })),
		sources: Type.Optional(Type.Array(MemorySourceSchema, { maxItems: 16 })),
	},
	{ additionalProperties: false },
);
export type MemoryCreateInput = Static<typeof MemoryCreateInputSchema>;

export const MemoryEditPatchSchema = Type.Object(
	{
		title: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
		description: Type.Optional(Type.String({ maxLength: 200 })),
		body: Type.Optional(Type.String({ maxLength: 20000 })),
		claim: Type.Optional(ClaimSchema),
		host: Type.Optional(Type.String({ maxLength: 64 })),
		sources: Type.Optional(Type.Array(MemorySourceSchema, { maxItems: 16 })),
	},
	{ additionalProperties: false },
);
export type MemoryEditPatch = Static<typeof MemoryEditPatchSchema>;

export const MemoryRevisionResultSchema = Type.Object(
	{ revisionId: Type.Optional(Type.Integer({ minimum: 1 })) },
	{ additionalProperties: false },
);

export const MemoryDeleteResultSchema = Type.Object(
	{ removed: Type.Boolean(), revisionId: Type.Optional(Type.Integer({ minimum: 1 })) },
	{ additionalProperties: false },
);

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

/** 记忆错误文本的前缀码（`<码>: <说明>`）。 */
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
