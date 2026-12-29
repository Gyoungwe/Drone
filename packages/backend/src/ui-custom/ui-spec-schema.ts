import type { UiSpecActionKind, UiSpecMountSlot, UiSpecPrimitiveType } from "@gyoungwe/drone-contracts";
import { type TProperties, Type } from "typebox";
import { UI_NAV_ROUTE_TARGETS } from "./ui-overrides-schema";

export {
	analyzeUiSpecGraph,
	assertSafeHref,
	assertSafeUiSpecText,
	isSafeViewId,
	type UiSpecGraphStats,
	validateUiSpecV1,
} from "./ui-spec-validate";

export const UI_SPEC_PRIMITIVES = [
	"Stack",
	"Grid",
	"Card",
	"Text",
	"Metric",
	"Badge",
	"Table",
	"BarRow",
	"KeyValue",
	"Divider",
	"Tabs",
	"Button",
	"EmptyState",
	"CodeBlock",
	"Link",
] as const satisfies readonly UiSpecPrimitiveType[];

export const UI_SPEC_ACTION_KINDS = [
	"send_prompt",
	"open_route",
	"open_file",
	"run_skill",
	"copy_text",
	"toggle_state",
] as const satisfies readonly UiSpecActionKind[];

export const UI_SPEC_MOUNT_SLOTS = [
	"inline",
	"inspector",
	"dock",
	"home",
] as const satisfies readonly UiSpecMountSlot[];

export const MAX_UI_SPEC_DEPTH = 8;
export const MAX_UI_SPEC_NODES = 200;
export const MAX_UI_SPEC_BYTES = 65_536;
export const MAX_UI_SPEC_TABLE_ROWS = 200;
export const MAX_UI_SPEC_TABLE_COLS = 20;
export const MAX_UI_SPEC_STATE_KEYS = 32;
export const MAX_UI_SPEC_ACTIONS = 32;
export const MAX_UI_VIEWS_PER_SCOPE = 32;

const STRICT = { additionalProperties: false } as const;
const lit = <T extends string | number>(values: readonly T[]) =>
	Type.Union(values.map((v) => Type.Literal(v)));
const obj = <T extends TProperties>(props: T) => Type.Object(props, STRICT);
const str = (minLength: number, maxLength: number) => Type.String({ minLength, maxLength });
const optStr = (maxLength: number) => Type.Optional(Type.String({ maxLength }));
const ID_STR = Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$" });
export const ELEM_ID_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/u;
const ELEM_ID = Type.String({ pattern: ELEM_ID_RE.source });
const STATE_KEY = Type.String({ pattern: "^[a-zA-Z][a-zA-Z0-9_]{0,47}$" });
const ICON_STR = Type.String({ pattern: "^[a-z][a-z0-9-]{0,31}$" });
const GAP = lit(["xs", "sm", "md", "lg"] as const);
const TONE = lit(["neutral", "ok", "idle", "working", "warn", "err"] as const);
const MTONE = lit(["neutral", "ok", "warn", "err"] as const);
const STATE_VAL = Type.Union([Type.String({ maxLength: 500 }), Type.Number(), Type.Boolean()]);
const CHILDREN = Type.Optional(Type.Array(ELEM_ID, { maxItems: 64 }));

export const UiSpecActionSchema = Type.Union([
	obj({ kind: Type.Literal("send_prompt"), prompt: str(1, 1000), autoSend: Type.Optional(Type.Boolean()) }),
	obj({ kind: Type.Literal("open_route"), route: lit(UI_NAV_ROUTE_TARGETS) }),
	obj({ kind: Type.Literal("open_file"), path: str(1, 240) }),
	obj({
		kind: Type.Literal("run_skill"),
		skillSlug: Type.String({
			pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}(?:[:/][a-zA-Z0-9][a-zA-Z0-9._-]{0,63})?$",
		}),
		args: optStr(400),
	}),
	obj({ kind: Type.Literal("copy_text"), text: str(1, 4000) }),
	obj({ kind: Type.Literal("toggle_state"), key: STATE_KEY, value: Type.Optional(STATE_VAL) }),
]);

export const UiSpecElementSchema = Type.Union([
	obj({
		type: Type.Literal("Stack"),
		props: Type.Optional(
			obj({
				direction: Type.Optional(lit(["row", "column"] as const)),
				gap: Type.Optional(GAP),
				align: Type.Optional(lit(["start", "center", "end", "stretch"] as const)),
				justify: Type.Optional(lit(["start", "center", "end", "between"] as const)),
				wrap: Type.Optional(Type.Boolean()),
			}),
		),
		children: CHILDREN,
	}),
	obj({
		type: Type.Literal("Grid"),
		props: Type.Optional(
			obj({ columns: Type.Optional(lit([1, 2, 3, 4] as const)), gap: Type.Optional(GAP) }),
		),
		children: CHILDREN,
	}),
	obj({
		type: Type.Literal("Card"),
		props: Type.Optional(
			obj({
				title: optStr(80),
				subtitle: optStr(160),
				density: Type.Optional(lit(["compact", "normal"] as const)),
				tone: Type.Optional(lit(["default", "muted", "accent"] as const)),
			}),
		),
		children: CHILDREN,
	}),
	obj({
		type: Type.Literal("Text"),
		props: obj({
			content: str(1, 2000),
			variant: Type.Optional(lit(["heading", "subheading", "body", "muted", "mono"] as const)),
			maxLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 24 })),
		}),
	}),
	obj({
		type: Type.Literal("Metric"),
		props: obj({
			label: str(1, 64),
			value: str(1, 64),
			unit: optStr(24),
			delta: optStr(32),
			tone: Type.Optional(MTONE),
		}),
	}),
	obj({ type: Type.Literal("Badge"), props: obj({ label: str(1, 48), tone: Type.Optional(TONE) }) }),
	obj({
		type: Type.Literal("Table"),
		props: obj({
			columns: Type.Array(
				obj({
					key: Type.String({ pattern: "^[a-zA-Z0-9_.-]{1,48}$" }),
					label: str(1, 48),
					align: Type.Optional(lit(["left", "center", "right"] as const)),
					numeric: Type.Optional(Type.Boolean()),
				}),
				{ minItems: 1, maxItems: MAX_UI_SPEC_TABLE_COLS },
			),
			rows: Type.Array(Type.Record(Type.String({ pattern: "^[a-zA-Z0-9_.-]{1,48}$" }), STATE_VAL), {
				maxItems: MAX_UI_SPEC_TABLE_ROWS,
			}),
			caption: optStr(120),
			compact: Type.Optional(Type.Boolean()),
		}),
	}),
	obj({
		type: Type.Literal("BarRow"),
		props: obj({
			label: str(1, 64),
			value: Type.Number(),
			max: Type.Optional(Type.Number()),
			displayValue: optStr(32),
			tone: Type.Optional(MTONE),
		}),
	}),
	obj({
		type: Type.Literal("KeyValue"),
		props: obj({
			items: Type.Array(
				obj({
					key: str(1, 64),
					value: str(1, 240),
					mono: Type.Optional(Type.Boolean()),
					tone: Type.Optional(MTONE),
				}),
				{ minItems: 1, maxItems: 40 },
			),
			layout: Type.Optional(lit(["horizontal", "stacked"] as const)),
		}),
	}),
	obj({ type: Type.Literal("Divider"), props: Type.Optional(obj({ label: optStr(48) })) }),
	obj({
		type: Type.Literal("Tabs"),
		props: obj({
			tabs: Type.Array(obj({ id: ID_STR, label: str(1, 40), elementId: Type.Optional(ELEM_ID) }), {
				minItems: 1,
				maxItems: 8,
			}),
			bindStateKey: Type.Optional(STATE_KEY),
			defaultTab: Type.Optional(ID_STR),
		}),
	}),
	obj({
		type: Type.Literal("Button"),
		props: obj({
			label: str(1, 48),
			variant: Type.Optional(lit(["primary", "secondary", "ghost", "destructive"] as const)),
			size: Type.Optional(lit(["xs", "sm", "md"] as const)),
			icon: Type.Optional(ICON_STR),
			actionId: ELEM_ID,
			disabledWhenStateKey: Type.Optional(STATE_KEY),
		}),
	}),
	obj({
		type: Type.Literal("EmptyState"),
		props: obj({
			title: str(1, 80),
			hint: optStr(200),
			icon: Type.Optional(ICON_STR),
			actionId: Type.Optional(ELEM_ID),
			actionLabel: optStr(40),
		}),
	}),
	obj({
		type: Type.Literal("CodeBlock"),
		props: obj({
			code: str(1, 4000),
			language: Type.Optional(Type.String({ pattern: "^[a-z0-9+#._-]{1,24}$" })),
			caption: optStr(100),
			copyable: Type.Optional(Type.Boolean()),
		}),
	}),
	obj({
		type: Type.Literal("Link"),
		props: obj({ label: str(1, 80), href: str(8, 512), external: Type.Optional(Type.Boolean()) }),
	}),
]);

export const UiSpecV1Schema = obj({
	schemaVersion: Type.Literal(1),
	id: ID_STR,
	title: str(1, 80),
	description: optStr(240),
	mounts: Type.Array(lit(UI_SPEC_MOUNT_SLOTS), { minItems: 1, maxItems: 4 }),
	root: ELEM_ID,
	state: Type.Optional(Type.Record(STATE_KEY, STATE_VAL)),
	elements: Type.Record(ELEM_ID, UiSpecElementSchema),
	actions: Type.Optional(Type.Record(ELEM_ID, UiSpecActionSchema)),
	metadata: Type.Optional(
		obj({
			author: optStr(64),
			tags: Type.Optional(Type.Array(Type.String({ pattern: "^[a-zA-Z0-9._-]{1,32}$" }), { maxItems: 8 })),
			requiredSkills: Type.Optional(
				Type.Array(Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,63}$" }), { maxItems: 8 }),
			),
			templateId: Type.Optional(ID_STR),
		}),
	),
});

export const UI_SPEC_CATALOG_SUMMARY = {
	schemaVersion: 1,
	primitives: UI_SPEC_PRIMITIVES,
	actions: UI_SPEC_ACTION_KINDS,
	mounts: UI_SPEC_MOUNT_SLOTS,
	limits: {
		maxDepth: MAX_UI_SPEC_DEPTH,
		maxNodes: MAX_UI_SPEC_NODES,
		maxBytes: MAX_UI_SPEC_BYTES,
		maxTableRows: MAX_UI_SPEC_TABLE_ROWS,
		maxTableCols: MAX_UI_SPEC_TABLE_COLS,
	},
} as const;
