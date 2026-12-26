import { type Static, Type } from "typebox";

/** Versioned `pi.events` request/reply channel between `@gyoungwe/drone-harness` and Drone host. */
export const SLIDES_COMMAND_TOPIC = "drone:slides/command/v1";

export const SLIDE_INSPECT_TOOL = "slide_inspect";
export const SLIDE_EDIT_TOOL = "slide_edit";
export const SLIDES_TOOLS = [SLIDE_INSPECT_TOOL, SLIDE_EDIT_TOOL] as const;

export const SLIDES_DOMAIN_NAMESPACE = {
	name: "domain.figures-presentation",
	description: "Slide Studio structured slide inspection, editing, revision history and native PPTX export",
} as const;

export const slideInspectParams = Type.Object(
	{
		action: Type.Union(
			[
				Type.Literal("deck_status"),
				Type.Literal("inspect_slide"),
				Type.Literal("list_history"),
				Type.Literal("diff_revisions"),
			],
			{
				description:
					"Read-only slide inspection action: deck_status, inspect_slide, list_history, or diff_revisions.",
			},
		),
		deckId: Type.Optional(Type.String({ maxLength: 120, description: "Registered Slide Studio deck ID." })),
		deckDir: Type.Optional(
			Type.String({
				maxLength: 512,
				description: "Deck directory path (inside workspace or registered deck).",
			}),
		),
		slideIndex: Type.Optional(
			Type.Integer({ minimum: 1, description: "1-based slide index (required for inspect_slide)." }),
		),
		limit: Type.Optional(
			Type.Integer({ minimum: 1, maximum: 50, description: "Max revisions to return (default 20, max 50)." }),
		),
		slideId: Type.Optional(
			Type.String({ maxLength: 120, description: "Optional slide stem filter for history or diff." }),
		),
		fromRev: Type.Optional(
			Type.String({ maxLength: 32, description: "Source revision ID for diff_revisions (e.g. r0001)." }),
		),
		toRev: Type.Optional(
			Type.String({ maxLength: 32, description: "Target revision ID for diff_revisions (e.g. r0003)." }),
		),
	},
	{ additionalProperties: false },
);

export type SlideInspectParams = Static<typeof slideInspectParams>;

const slideBboxSchema = Type.Object(
	{
		x: Type.Number(),
		y: Type.Number(),
		w: Type.Number(),
		h: Type.Number(),
	},
	{ additionalProperties: false },
);

const slideTextRunSchema = Type.Object(
	{
		text: Type.String(),
		bold: Type.Optional(Type.Boolean()),
		italic: Type.Optional(Type.Boolean()),
		fill: Type.Optional(Type.String()),
		fontSize: Type.Optional(Type.Number()),
	},
	{ additionalProperties: false },
);

const slideElementOpSchema = Type.Union([
	Type.Object(
		{
			op: Type.Literal("update_text"),
			elementId: Type.String({ minLength: 1 }),
			text: Type.String(),
			runs: Type.Optional(Type.Array(slideTextRunSchema)),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			op: Type.Literal("transform"),
			elementId: Type.String({ minLength: 1 }),
			x: Type.Optional(Type.Number()),
			y: Type.Optional(Type.Number()),
			width: Type.Optional(Type.Number()),
			height: Type.Optional(Type.Number()),
			dx: Type.Optional(Type.Number()),
			dy: Type.Optional(Type.Number()),
			rotate: Type.Optional(Type.Number()),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			op: Type.Literal("update_style"),
			elementId: Type.String({ minLength: 1 }),
			fill: Type.Optional(Type.String()),
			stroke: Type.Optional(Type.String()),
			strokeWidth: Type.Optional(Type.Number()),
			opacity: Type.Optional(Type.Number()),
			fontSize: Type.Optional(Type.Number()),
			fontFamily: Type.Optional(Type.String()),
			fontWeight: Type.Optional(Type.String()),
			textAnchor: Type.Optional(
				Type.Union([Type.Literal("start"), Type.Literal("middle"), Type.Literal("end")]),
			),
			rx: Type.Optional(Type.Number()),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			op: Type.Literal("delete"),
			elementId: Type.String({ minLength: 1 }),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			op: Type.Literal("insert"),
			kind: Type.Union([
				Type.Literal("text"),
				Type.Literal("shape"),
				Type.Literal("image"),
				Type.Literal("connector"),
				Type.Literal("table"),
				Type.Literal("chart"),
				Type.Literal("formula"),
			]),
			elementId: Type.Optional(Type.String()),
			bbox: slideBboxSchema,
			props: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
			nativeJson: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			op: Type.Literal("update_native_payload"),
			elementId: Type.String({ minLength: 1 }),
			kind: Type.Union([Type.Literal("table"), Type.Literal("chart"), Type.Literal("formula")]),
			nativeJson: Type.Record(Type.String(), Type.Unknown()),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			op: Type.Literal("set_semantic_role"),
			elementId: Type.String({ minLength: 1 }),
			role: Type.Union([
				Type.Literal("header"),
				Type.Literal("footer"),
				Type.Literal("page-number"),
				Type.Literal("logo"),
				Type.Literal("background"),
				Type.Literal("chrome"),
				Type.Literal("decoration"),
				Type.Literal("watermark"),
				Type.Null(),
			]),
		},
		{ additionalProperties: false },
	),
]);

export const slideEditParams = Type.Object(
	{
		action: Type.Union(
			[
				Type.Literal("patch_elements"),
				Type.Literal("update_notes"),
				Type.Literal("manage_slides"),
				Type.Literal("checkpoint"),
				Type.Literal("rollback"),
				Type.Literal("export_pptx"),
			],
			{
				description:
					"Deterministic slide mutation/export action: patch_elements, update_notes, manage_slides, checkpoint, rollback, or export_pptx.",
			},
		),
		deckId: Type.Optional(Type.String({ maxLength: 120, description: "Registered Slide Studio deck ID." })),
		deckDir: Type.Optional(
			Type.String({
				maxLength: 512,
				description: "Deck directory path (inside workspace or registered deck).",
			}),
		),
		expectedHeadRev: Type.Optional(
			Type.String({
				maxLength: 32,
				description:
					"Required for write actions: latest headRevId from slide_inspect or previous slide_edit (optimistic lock).",
			}),
		),
		acknowledgeUserEditRev: Type.Optional(
			Type.String({
				maxLength: 32,
				description:
					"Optional lastUserRevId confirming you reviewed recent user edits before modifying a protected element.",
			}),
		),
		summary: Type.Optional(
			Type.String({
				maxLength: 300,
				description:
					"Required for write actions: concise human-readable summary recorded in revision history.",
			}),
		),
		slideIndex: Type.Optional(Type.Integer({ minimum: 1, description: "1-based slide index." })),
		ops: Type.Optional(
			Type.Array(slideElementOpSchema, { description: "Element patch operations for patch_elements." }),
		),
		markdown: Type.Optional(Type.String({ description: "Speaker notes markdown for update_notes." })),
		op: Type.Optional(
			Type.Union([
				Type.Literal("reorder"),
				Type.Literal("duplicate"),
				Type.Literal("delete"),
				Type.Literal("insert_blank"),
			]),
		),
		order: Type.Optional(
			Type.Array(Type.String(), { description: "Slide stem order for manage_slides reorder." }),
		),
		insertAfter: Type.Optional(Type.Integer({ minimum: 0 })),
		title: Type.Optional(Type.String({ maxLength: 160 })),
		pageRole: Type.Optional(
			Type.Union([
				Type.Literal("cover"),
				Type.Literal("toc"),
				Type.Literal("section"),
				Type.Literal("content"),
				Type.Literal("ending"),
			]),
		),
		label: Type.Optional(Type.String({ maxLength: 120, description: "Checkpoint milestone label." })),
		targetRev: Type.Optional(Type.String({ maxLength: 32, description: "Target revision ID for rollback." })),
		scope: Type.Optional(Type.Union([Type.Literal("deck"), Type.Literal("slide")])),
		mode: Type.Optional(Type.Union([Type.Literal("native"), Type.Literal("roundtrip")])),
		nativeChartsAndTables: Type.Optional(Type.Boolean()),
		pptxStructure: Type.Optional(Type.Union([Type.Literal("flat"), Type.Literal("structured")])),
		outputName: Type.Optional(Type.String({ maxLength: 120 })),
	},
	{ additionalProperties: false },
);

export type SlideEditParams = Static<typeof slideEditParams>;
