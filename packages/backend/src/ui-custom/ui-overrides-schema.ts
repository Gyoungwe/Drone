import {
	assertNoForbiddenKeys,
	type DockCustomPreset,
	type HomeShortcutCard,
	scanHarnessText,
	type UiHideableInspectorTab,
	type UiHideableSidebarRoute,
	type UiOverrideScope,
	type UiOverridesEffective,
	type UiOverridesV1,
	type UiSidebarRoute,
} from "@gyoungwe/drone-contracts";
import { type TProperties, Type } from "typebox";
import { Value } from "typebox/value";

export const UI_THEME_PRESETS = ["warm-alabaster", "light-glass"] as const;
export const UI_ACCENT_PALETTES = ["pine", "terracotta", "slate-sage", "ochre-ink"] as const;
export const UI_FONT_SIZES = [13, 14, 15, 16] as const;
export const UI_READING_LINE_HEIGHTS = ["compact", "standard", "relaxed"] as const;
export const UI_TABLE_DENSITIES = ["compact", "normal"] as const;
export const UI_HIDEABLE_SIDEBAR_ROUTES = ["slides", "squadron", "resources", "projects"] as const;
export const UI_LOCKED_SIDEBAR_ROUTES = new Set<string>(["home", "settings"]);
export const UI_ALL_SIDEBAR_ROUTES = "home projects knowledge literature slides squadron resources".split(
	" ",
) as UiSidebarRoute[];
export const UI_NAV_ROUTE_TARGETS = [...UI_ALL_SIDEBAR_ROUTES, "settings"] as const;
export const UI_HIDEABLE_INSPECTOR_TABS = ["swarm", "links", "files", "compute", "ledger"] as const;
export const UI_LOCKED_INSPECTOR_TABS = new Set<string>(["overview"]);
export const UI_DEFAULT_OVERVIEW_SECTIONS = "tasks packages files artifacts memory custom-views".split(" ");
export const UI_BUILTIN_DOCK_PRESETS = ["focus", "paper-reading", "pipeline-ops", "lab-studio"] as const;
export const MAX_DOCK_CUSTOM_PRESETS = 6;
export const MAX_HOME_SHORTCUT_CARDS = 6;

export const DEFAULT_UI_OVERRIDES_EFFECTIVE: UiOverridesEffective = {
	schemaVersion: 1,
	themePreset: "warm-alabaster",
	accentPalette: "pine",
	fontSize: 14,
	readingLineHeight: "standard",
	tableDensity: "normal",
	sidebar: { hiddenRoutes: [], routeOrder: [...UI_ALL_SIDEBAR_ROUTES] },
	inspector: {
		hiddenTabs: [],
		overviewSectionOrder: [...UI_DEFAULT_OVERVIEW_SECTIONS],
		defaultCollapsedSections: [],
	},
	dock: { activePreset: "focus", customPresets: [] },
	homeCards: [],
};

export function cloneDefaultUiOverridesEffective(): UiOverridesEffective {
	return structuredClone(DEFAULT_UI_OVERRIDES_EFFECTIVE);
}

const STRICT = { additionalProperties: false } as const;
const ID_STR = Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$" });
const SEC_ARR = Type.Array(Type.String({ pattern: "^[a-z][a-z0-9_-]{0,31}$" }), { maxItems: 16 });
const BUILTIN_PRESETS = new Set<string>(UI_BUILTIN_DOCK_PRESETS);
const HIDEABLE_ROUTES = new Set<string>(UI_HIDEABLE_SIDEBAR_ROUTES);
const ALL_ROUTES = new Set<string>(UI_ALL_SIDEBAR_ROUTES);
const HIDEABLE_TABS = new Set<string>(UI_HIDEABLE_INSPECTOR_TABS);
const HTML_TAG_RE = /<\s*\/?\s*[a-z][a-z0-9:-]*(?:[\s/>]|$)/iu;
const DANGEROUS_URI_RE = /\b(?:javascript|vbscript|file)\s*:|data\s*:\s*text\/html/iu;
const CSS_INJECT_RE = /\bexpression\s*\(|@import\b|\burl\s*\(/iu;
const PROMPT_XSS_RE =
	/<\s*\/?\s*(?:script|iframe|svg|img|style|object|embed)\b|(?:\b(?:javascript|vbscript)\s*:|data\s*:\s*text\/html)/iu;
const SCHEME_PREFIX_RE = /^(?:https?|javascript|vbscript|data|file):/iu;
const PROJECT_FORBIDDEN =
	"themePreset accentPalette fontSize readingLineHeight tableDensity sidebar inspector".split(
		" ",
	) as (keyof UiOverridesV1)[];
const lit = <T extends string | number>(values: readonly T[]) =>
	Type.Union(values.map((v) => Type.Literal(v)));
const obj = <T extends TProperties>(props: T) => Type.Object(props, STRICT);
const str = (pattern: string) => Type.String({ pattern });

const DockSchema = obj({
	activePreset: Type.Optional(ID_STR),
	customPresets: Type.Optional(
		Type.Array(
			obj({
				id: ID_STR,
				name: Type.String({ minLength: 1, maxLength: 48 }),
				description: Type.Optional(Type.String({ maxLength: 160 })),
				panels: Type.Array(str("^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$"), { minItems: 1, maxItems: 8 }),
				splitDirection: Type.Optional(lit(["horizontal", "vertical"] as const)),
				inspectorVisible: Type.Optional(Type.Boolean()),
				sidebarVisible: Type.Optional(Type.Boolean()),
			}),
			{ maxItems: MAX_DOCK_CUSTOM_PRESETS },
		),
	),
});

const HomeCardsSchema = Type.Array(
	obj({
		id: ID_STR,
		title: Type.String({ minLength: 1, maxLength: 48 }),
		subtitle: Type.Optional(Type.String({ maxLength: 120 })),
		icon: Type.Optional(str("^[a-z][a-z0-9-]{0,31}$")),
		action: Type.Union([
			obj({ kind: Type.Literal("open_route"), route: lit(UI_NAV_ROUTE_TARGETS) }),
			obj({ kind: Type.Literal("open_custom_view"), viewId: str("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$") }),
			obj({
				kind: Type.Literal("run_skill"),
				skillSlug: str("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}(?:[:/][a-zA-Z0-9][a-zA-Z0-9._-]{0,63})?$"),
			}),
			obj({ kind: Type.Literal("prefill_prompt"), prompt: Type.String({ minLength: 1, maxLength: 500 }) }),
		]),
	}),
	{ maxItems: MAX_HOME_SHORTCUT_CARDS },
);

export const GlobalUiOverridesSchema = obj({
	schemaVersion: Type.Literal(1),
	themePreset: Type.Optional(lit(UI_THEME_PRESETS)),
	accentPalette: Type.Optional(lit(UI_ACCENT_PALETTES)),
	fontSize: Type.Optional(lit(UI_FONT_SIZES)),
	readingLineHeight: Type.Optional(lit(UI_READING_LINE_HEIGHTS)),
	tableDensity: Type.Optional(lit(UI_TABLE_DENSITIES)),
	sidebar: Type.Optional(
		obj({
			hiddenRoutes: Type.Optional(Type.Array(lit(UI_HIDEABLE_SIDEBAR_ROUTES), { maxItems: 4 })),
			routeOrder: Type.Optional(Type.Array(lit(UI_ALL_SIDEBAR_ROUTES), { maxItems: 7 })),
		}),
	),
	inspector: Type.Optional(
		obj({
			hiddenTabs: Type.Optional(Type.Array(lit(UI_HIDEABLE_INSPECTOR_TABS), { maxItems: 5 })),
			overviewSectionOrder: Type.Optional(SEC_ARR),
			defaultCollapsedSections: Type.Optional(SEC_ARR),
		}),
	),
	dock: Type.Optional(DockSchema),
	homeCards: Type.Optional(HomeCardsSchema),
});

export const ProjectUiOverridesSchema = obj({
	schemaVersion: Type.Literal(1),
	dock: Type.Optional(DockSchema),
	homeCards: Type.Optional(HomeCardsSchema),
});

function assertSafeUiLabel(text: string | undefined, field: string, required: boolean): void {
	if (text === undefined) return;
	if (required && !text.trim()) throw new Error(`UI overrides ${field} must not be blank`);
	if (HTML_TAG_RE.test(text) || DANGEROUS_URI_RE.test(text) || CSS_INJECT_RE.test(text)) {
		throw new Error(`Unsafe HTML, URI, or CSS payload blocked in uiOverrides.${field}`);
	}
}

function assertNoTraversalToken(token: string, field: string): void {
	if (token.includes("..") || SCHEME_PREFIX_RE.test(token)) {
		throw new Error(`Unsafe identifier blocked in uiOverrides.${field}`);
	}
}

function validateUiSubfields(payload: UiOverridesV1): void {
	if (payload.dock?.activePreset) assertNoTraversalToken(payload.dock.activePreset, "dock.activePreset");
	for (const preset of payload.dock?.customPresets ?? []) {
		assertNoTraversalToken(preset.id, "dock.customPresets.id");
		assertSafeUiLabel(preset.name, "dock.customPresets.name", true);
		assertSafeUiLabel(preset.description, "dock.customPresets.description", false);
		for (const panel of preset.panels) assertNoTraversalToken(panel, "dock.customPresets.panels");
	}
	for (const card of payload.homeCards ?? []) {
		assertNoTraversalToken(card.id, "homeCards.id");
		assertSafeUiLabel(card.title, "homeCards.title", true);
		assertSafeUiLabel(card.subtitle, "homeCards.subtitle", false);
		if (card.action.kind === "open_custom_view") {
			assertNoTraversalToken(card.action.viewId, "homeCards.action.viewId");
		} else if (card.action.kind === "run_skill") {
			assertNoTraversalToken(card.action.skillSlug, "homeCards.action.skillSlug");
		} else if (card.action.kind === "prefill_prompt") {
			if (!card.action.prompt.trim())
				throw new Error("UI overrides homeCards.action.prompt must not be blank");
			if (PROMPT_XSS_RE.test(card.action.prompt)) {
				throw new Error("Unsafe HTML or URI payload blocked in uiOverrides.homeCards.action.prompt");
			}
		}
	}
}

export function validateUiOverridesPayload(raw: unknown, scope: UiOverrideScope = "global"): UiOverridesV1 {
	assertNoForbiddenKeys(raw, "uiOverrides");
	const schema = scope === "project" ? ProjectUiOverridesSchema : GlobalUiOverridesSchema;
	if (!Value.Check(schema, raw)) {
		throw new Error(
			scope === "project"
				? "Project UI overrides may only configure dock and homeCards"
				: "Invalid UI overrides: unknown field, locked route/tab, or schema violation",
		);
	}
	scanHarnessText(raw, "uiOverrides");
	const payload = raw as UiOverridesV1;
	validateUiSubfields(payload);
	const presetIds = payload.dock?.customPresets?.map((item) => item.id) ?? [];
	if (new Set(presetIds).size !== presetIds.length) throw new Error("Duplicate dock customPreset id");
	if (presetIds.some((id) => BUILTIN_PRESETS.has(id))) {
		throw new Error("Dock customPreset id must not collide with built-in presets");
	}
	const cardIds = payload.homeCards?.map((item) => item.id) ?? [];
	if (new Set(cardIds).size !== cardIds.length) throw new Error("Duplicate homeCard id");
	return structuredClone(payload);
}

const LOCK_RULES = {
	routeOrder: [ALL_ROUTES, new Set<string>()] as const,
	sidebar: [HIDEABLE_ROUTES, UI_LOCKED_SIDEBAR_ROUTES] as const,
	inspector: [HIDEABLE_TABS, UI_LOCKED_INSPECTOR_TABS] as const,
};

function dedupeAllowed<T extends string>(
	items: readonly string[] | undefined,
	rule: keyof typeof LOCK_RULES,
	w: string[],
): T[] {
	const [allowed, locked] = LOCK_RULES[rule];
	const out: T[] = [];
	for (const item of items ?? []) {
		if (locked.has(item)) w.push(`TCB locked ${rule} cannot be hidden: ${item}`);
		else if (!allowed.has(item)) w.push(`Ignored invalid ${rule}: ${item}`);
		else if (!out.includes(item as T)) out.push(item as T);
	}
	return out;
}

function resolveDock(
	g: UiOverridesV1 | null,
	p: UiOverridesV1 | null,
	w: string[],
): UiOverridesEffective["dock"] {
	const byId = new Map<string, DockCustomPreset>();
	for (const preset of [...(g?.dock?.customPresets ?? []), ...(p?.dock?.customPresets ?? [])]) {
		if (BUILTIN_PRESETS.has(preset.id)) w.push(`Ignored colliding dock preset: ${preset.id}`);
		else byId.set(preset.id, structuredClone(preset));
	}
	let customPresets = [...byId.values()];
	if (customPresets.length > MAX_DOCK_CUSTOM_PRESETS) {
		w.push(`Clamped dock customPresets to max ${MAX_DOCK_CUSTOM_PRESETS}`);
		customPresets = customPresets.slice(0, MAX_DOCK_CUSTOM_PRESETS);
	}
	const req = p?.dock?.activePreset ?? g?.dock?.activePreset ?? "focus";
	const valid = BUILTIN_PRESETS.has(req) || customPresets.some((item) => item.id === req);
	if (!valid) w.push(`Unknown dock preset "${req}"; fell back to "focus"`);
	return { activePreset: valid ? req : "focus", customPresets };
}

export function enforceUiOverridesInvariants(
	g: UiOverridesV1 | null,
	p: UiOverridesV1 | null,
): { effective: UiOverridesEffective; clampWarnings: string[] } {
	const w: string[] = [];
	const d = DEFAULT_UI_OVERRIDES_EFFECTIVE;
	for (const f of PROJECT_FORBIDDEN) {
		if (p?.[f] !== undefined) w.push(`Ignored project-level global-only field: ${f}`);
	}
	const rawCards: readonly HomeShortcutCard[] = p?.homeCards ?? g?.homeCards ?? [];
	if (rawCards.length > MAX_HOME_SHORTCUT_CARDS)
		w.push(`Clamped homeCards to max ${MAX_HOME_SHORTCUT_CARDS}`);
	const routeOrder = dedupeAllowed<UiSidebarRoute>(g?.sidebar?.routeOrder, "routeOrder", w);
	for (const r of UI_ALL_SIDEBAR_ROUTES) if (!routeOrder.includes(r)) routeOrder.push(r);
	const hiddenRoutes = dedupeAllowed<UiHideableSidebarRoute>(g?.sidebar?.hiddenRoutes, "sidebar", w);
	const hiddenTabs = dedupeAllowed<UiHideableInspectorTab>(g?.inspector?.hiddenTabs, "inspector", w);
	const secOrder = g?.inspector?.overviewSectionOrder;
	return {
		effective: {
			schemaVersion: 1,
			themePreset: g?.themePreset ?? d.themePreset,
			accentPalette: g?.accentPalette ?? d.accentPalette,
			fontSize: g?.fontSize ?? d.fontSize,
			readingLineHeight: g?.readingLineHeight ?? d.readingLineHeight,
			tableDensity: g?.tableDensity ?? d.tableDensity,
			sidebar: { hiddenRoutes, routeOrder },
			inspector: {
				hiddenTabs,
				overviewSectionOrder: secOrder?.length ? [...new Set(secOrder)] : [...UI_DEFAULT_OVERVIEW_SECTIONS],
				defaultCollapsedSections: [...new Set(g?.inspector?.defaultCollapsedSections ?? [])],
			},
			dock: resolveDock(g, p, w),
			homeCards: rawCards.slice(0, MAX_HOME_SHORTCUT_CARDS).map((card) => structuredClone(card)),
		},
		clampWarnings: w,
	};
}
