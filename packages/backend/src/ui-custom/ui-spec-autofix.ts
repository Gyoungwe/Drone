import { assertNoForbiddenKeys, scanHarnessText, type UiSpecV1 } from "@gyoungwe/drone-contracts";
import {
	assertSafeHref,
	assertSafeUiSpecText,
	MAX_UI_SPEC_BYTES,
	MAX_UI_SPEC_NODES,
	UI_SPEC_PRIMITIVES,
	validateUiSpecV1,
} from "./ui-spec-schema";

export { exportUiViewBundle, previewUiViewImport } from "./ui-spec-share";

const ALLOWED_PRIMITIVES = new Set<string>(UI_SPEC_PRIMITIVES);
const CONTAINER_PRIMITIVES = new Set(["Stack", "Grid", "Card"]);
const CONTAINER_ELEMENT_KEYS = new Set(["type", "props", "children"]);
const LEAF_ELEMENT_KEYS = new Set(["type", "props"]);
const PRIMITIVE_ALIASES: Readonly<
	Record<string, { readonly type: string; readonly defaultDirection?: "row" | "column" }>
> = {
	VStack: { type: "Stack", defaultDirection: "column" },
	HStack: { type: "Stack", defaultDirection: "row" },
	StatusBadge: { type: "Badge" },
	DataTable: { type: "Table" },
	Empty: { type: "EmptyState" },
	Code: { type: "CodeBlock" },
	KV: { type: "KeyValue" },
};
const DANGEROUS_PROP_KEYS_LOWER = new Set([
	"onclick",
	"onpress",
	"onload",
	"onerror",
	"dangerouslysetinnerhtml",
	"innerhtml",
	"outerhtml",
	"html",
	"script",
	"srcdoc",
	"position",
	"zindex",
	"eval",
]);
const EVENT_HANDLER_PROP_RE = /^on[a-z]/iu;
const STRIPPABLE_VISUAL_PROPS = new Set([
	"color",
	"backgroundColor",
	"background",
	"fontSize",
	"fontWeight",
	"fontFamily",
	"boxShadow",
	"borderRadius",
	"borderColor",
	"border",
	"padding",
	"margin",
	"className",
	"width",
	"height",
	"opacity",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function clampSafeText(value: unknown, maxLen: number, field: string, warnings: string[]): unknown {
	if (typeof value !== "string") return value;
	assertSafeUiSpecText(value, field);
	if (value.length <= maxLen) return value;
	warnings.push(`Trimmed ${field} to ${maxLen} characters`);
	return `${value.slice(0, maxLen - 1)}…`;
}

function sanitizeElementInPlace(id: string, rawEl: unknown, warnings: string[]): void {
	if (!isPlainRecord(rawEl) || typeof rawEl.type !== "string") {
		throw new Error(`Invalid element "${id}" in UiSpec`);
	}
	let elType = rawEl.type;
	const alias = PRIMITIVE_ALIASES[elType];
	if (alias) {
		warnings.push(`Normalized primitive "${elType}" -> "${alias.type}" on "${id}"`);
		elType = alias.type;
		rawEl.type = elType;
		if (alias.defaultDirection) {
			if (!isPlainRecord(rawEl.props)) rawEl.props = {};
			const aliasProps = rawEl.props as Record<string, unknown>;
			if (aliasProps.direction === undefined) aliasProps.direction = alias.defaultDirection;
		}
	}
	if (!ALLOWED_PRIMITIVES.has(elType)) {
		throw new Error(`Disallowed UiSpec primitive "${elType}" on "${id}"`);
	}
	const allowedTopKeys = CONTAINER_PRIMITIVES.has(elType) ? CONTAINER_ELEMENT_KEYS : LEAF_ELEMENT_KEYS;
	for (const topKey of Object.keys(rawEl)) {
		if (!allowedTopKeys.has(topKey)) {
			throw new Error(`Disallowed top-level key "${topKey}" on element "${id}"`);
		}
	}
	const props = isPlainRecord(rawEl.props) ? rawEl.props : rawEl.props === undefined ? undefined : null;
	if (props === null) throw new Error(`Invalid props object on "${id}"`);
	if (props) {
		for (const key of Object.keys(props)) {
			if (DANGEROUS_PROP_KEYS_LOWER.has(key.toLowerCase()) || EVENT_HANDLER_PROP_RE.test(key)) {
				throw new Error(`Disallowed prop "${key}" on "${id}"`);
			}
			if (STRIPPABLE_VISUAL_PROPS.has(key)) {
				const v = props[key];
				if (typeof v === "string") {
					assertSafeUiSpecText(v, `elements.${id}.props.${key}`);
				} else if (typeof v !== "number" && typeof v !== "boolean") {
					throw new Error(`Disallowed complex value on visual prop "${key}" on "${id}"`);
				}
				delete props[key];
				warnings.push(`Stripped non-semantic visual prop "${key}" on "${id}"`);
			}
		}
	}
	if (rawEl.type === "Stack" || rawEl.type === "Grid") {
		if (!props) rawEl.props = {};
		const targetProps = rawEl.props as Record<string, unknown>;
		if (targetProps.gap === undefined) {
			targetProps.gap = "md";
			warnings.push(`Defaulted ${rawEl.type} gap="md" on "${id}"`);
		}
	} else if (rawEl.type === "Text" && props) {
		props.content = clampSafeText(props.content, 2000, `elements.${id}.content`, warnings);
	} else if (rawEl.type === "Card" && props) {
		props.subtitle = clampSafeText(props.subtitle, 160, `elements.${id}.subtitle`, warnings);
	}
}

function collectReferencedIds(elements: Record<string, unknown>): Set<string> {
	const referenced = new Set<string>();
	for (const el of Object.values(elements)) {
		if (!isPlainRecord(el)) continue;
		if (Array.isArray(el.children)) {
			for (const c of el.children) if (typeof c === "string") referenced.add(c);
		}
		if (el.type === "Tabs" && isPlainRecord(el.props) && Array.isArray(el.props.tabs)) {
			for (const tab of el.props.tabs) {
				if (isPlainRecord(tab) && typeof tab.elementId === "string") referenced.add(tab.elementId);
			}
		}
	}
	return referenced;
}

function assertOrphanTreeSafe(
	id: string,
	elements: Record<string, unknown>,
	visiting: Set<string>,
	checked: Set<string>,
): void {
	if (visiting.has(id)) throw new Error(`Cycle detected in UiSpec elements at "${id}"`);
	if (checked.has(id)) return;
	const el = elements[id];
	if (!isPlainRecord(el)) throw new Error(`Invalid element "${id}" in UiSpec`);
	const props = isPlainRecord(el.props) ? el.props : undefined;
	if (props) {
		if (el.type === "Link" && typeof props.href === "string") {
			assertSafeHref(props.href, `elements.${id}.href`);
		}
		const checkStrings = (val: unknown, field: string, mode: "label" | "code"): void => {
			if (typeof val === "string") assertSafeUiSpecText(val, field, mode);
			else if (Array.isArray(val)) {
				for (let i = 0; i < val.length; i += 1) checkStrings(val[i], `${field}[${i}]`, mode);
			} else if (isPlainRecord(val)) {
				for (const [k, v] of Object.entries(val)) checkStrings(v, `${field}.${k}`, mode);
			}
		};
		for (const [k, v] of Object.entries(props)) {
			const mode = el.type === "CodeBlock" && k === "code" ? "code" : "label";
			checkStrings(v, `elements.${id}.props.${k}`, mode);
		}
	}
	visiting.add(id);
	if (Array.isArray(el.children)) {
		for (const c of el.children) {
			if (typeof c === "string" && Object.hasOwn(elements, c)) {
				assertOrphanTreeSafe(c, elements, visiting, checked);
			}
		}
	}
	if (el.type === "Tabs" && props && Array.isArray(props.tabs)) {
		for (const tab of props.tabs) {
			if (isPlainRecord(tab) && typeof tab.elementId === "string" && Object.hasOwn(elements, tab.elementId)) {
				assertOrphanTreeSafe(tab.elementId, elements, visiting, checked);
			}
		}
	}
	visiting.delete(id);
	checked.add(id);
}

function pruneUnreachableElements(root: string, elements: Record<string, unknown>, warnings: string[]): void {
	const reachable = new Set<string>();
	const stack = [root];
	while (stack.length > 0) {
		const cur = stack.pop();
		if (!cur || reachable.has(cur)) continue;
		const el = elements[cur];
		if (!isPlainRecord(el)) continue;
		reachable.add(cur);
		if (Array.isArray(el.children)) {
			for (const c of el.children) if (typeof c === "string") stack.push(c);
		}
		if (el.type === "Tabs" && isPlainRecord(el.props) && Array.isArray(el.props.tabs)) {
			for (const tab of el.props.tabs) {
				if (isPlainRecord(tab) && typeof tab.elementId === "string") stack.push(tab.elementId);
			}
		}
	}
	const orphanVisiting = new Set<string>();
	const orphanChecked = new Set<string>();
	for (const key of Object.keys(elements)) {
		if (!reachable.has(key)) assertOrphanTreeSafe(key, elements, orphanVisiting, orphanChecked);
	}
	for (const key of Object.keys(elements)) {
		if (!reachable.has(key)) {
			delete elements[key];
			warnings.push(`Pruned unreachable orphan element "${key}"`);
		}
	}
}

/** Deterministic safe autofix for minor LLM formatting flaws; fail-closed on structural/security violations. */
export function autoFixUiSpec(raw: unknown): {
	readonly spec: UiSpecV1;
	readonly warnings: readonly string[];
} {
	assertNoForbiddenKeys(raw, "uiSpec");
	if (!isPlainRecord(raw)) throw new Error("UiSpec must be a plain object");
	const serialized = JSON.stringify(raw);
	if (!serialized || Buffer.byteLength(serialized, "utf8") > MAX_UI_SPEC_BYTES) {
		throw new Error(`UiSpec exceeds max byte budget (${MAX_UI_SPEC_BYTES} bytes)`);
	}
	scanHarnessText(raw, "uiSpec");
	const draft = structuredClone(raw) as Record<string, unknown>;
	const warnings: string[] = [];
	if (draft.schemaVersion === undefined) {
		draft.schemaVersion = 1;
		warnings.push("Filled missing schemaVersion=1");
	}
	if (draft.mounts === undefined && draft.mount !== undefined) {
		draft.mounts = draft.mount;
		delete draft.mount;
		warnings.push('Normalized "mount" to "mounts"');
	}
	if (draft.mounts === undefined) {
		draft.mounts = ["inline"];
		warnings.push('Defaulted mounts=["inline"]');
	} else if (Array.isArray(draft.mounts)) {
		const normMounts = [...new Set(draft.mounts.map((m) => (m === "home-card" ? "home" : m)))];
		if (normMounts.length !== draft.mounts.length || draft.mounts.includes("home-card")) {
			warnings.push("Normalized and deduplicated mounts");
		}
		draft.mounts = normMounts;
	}
	if (draft.description !== undefined) {
		draft.description = clampSafeText(draft.description, 240, "uiSpec.description", warnings);
	}
	if (!isPlainRecord(draft.elements)) throw new Error("UiSpec elements must be an object map");
	if (Object.keys(draft.elements).length > MAX_UI_SPEC_NODES) {
		throw new Error(`Element count out of bounds (1..${MAX_UI_SPEC_NODES})`);
	}
	for (const [id, el] of Object.entries(draft.elements)) sanitizeElementInPlace(id, el, warnings);
	if (draft.root === undefined) {
		const referenced = collectReferencedIds(draft.elements);
		const candidates = Object.keys(draft.elements).filter((id) => !referenced.has(id));
		if (candidates.length === 1 && candidates[0]) {
			draft.root = candidates[0];
			warnings.push(`Inferred root="${candidates[0]}"`);
		}
	}
	if (typeof draft.root === "string" && Object.hasOwn(draft.elements, draft.root)) {
		pruneUnreachableElements(draft.root, draft.elements, warnings);
	}
	return { spec: validateUiSpecV1(draft), warnings };
}
