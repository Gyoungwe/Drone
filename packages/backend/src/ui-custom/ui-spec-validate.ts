import {
	assertNoForbiddenKeys,
	scanHarnessText,
	type UiSpecAction,
	type UiSpecElement,
	type UiSpecPrimitiveType,
	type UiSpecV1,
} from "@gyoungwe/drone-contracts";
import { Value } from "typebox/value";
import {
	ELEM_ID_RE,
	MAX_UI_SPEC_ACTIONS,
	MAX_UI_SPEC_BYTES,
	MAX_UI_SPEC_DEPTH,
	MAX_UI_SPEC_NODES,
	MAX_UI_SPEC_STATE_KEYS,
	UiSpecV1Schema,
} from "./ui-spec-schema";

const HTML_TAG_RE = /<\s*\/?\s*[a-z][a-z0-9:-]*(?:[\s/>]|$)/iu;
const DANGEROUS_URI_RE =
	/\b(?:javascript|vbscript|file|blob|about)\s*:|\bdata\s*:\s*(?:text\/|image\/svg|application\/(?:xhtml|xml|javascript|ecmascript))/iu;
const CSS_INJECT_RE = /\bexpression\s*\(|@import\b|\burl\s*\(/iu;
const CODE_XSS_RE =
	/<\s*\/?\s*(?:script|iframe|svg|img|style|object|embed)\b|\b(?:javascript|vbscript)\s*:|\bdata\s*:\s*(?:text\/html|text\/javascript|image\/svg|application\/(?:xhtml|javascript|ecmascript))/iu;
const SCHEME_PREFIX_RE = /^(?:[a-z][a-z0-9+.-]*):/iu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character blocking
const STRICT_CTRL_OR_NEWLINE_RE = /[\r\n\u0000-\u001f\u007f]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional whitespace/control URL smuggling guard
const URL_RAW_UNSAFE_RE = /[\s\u0000-\u001f\u007f\\]/u;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/iu;
const SKILL_ARGS_SHELL_RE = /[;&|`$<>\\]/u;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const SENSITIVE_REL_PATH_RE =
	/(?:^|\/)(?:\.pi|\.ssh|\.aws|\.gnupg|\.azure|\.git|\.env(?:\.[^/]+)?|auth\.json|credentials\.json|permissions\.json|workspaces\.json|trust\.json|id_(?:rsa|ed25519)[^/]*|[^/]*\.(?:pem|key|p12|pfx))(?:\/|$)/iu;

export function isSafeViewId(id: string): boolean {
	return (
		Boolean(id) &&
		!id.includes("..") &&
		!id.endsWith(".") &&
		!SCHEME_PREFIX_RE.test(id) &&
		!WINDOWS_RESERVED_NAME_RE.test(id)
	);
}

export interface UiSpecGraphStats {
	readonly elementCount: number;
	readonly maxDepth: number;
	readonly primitiveTypes: readonly UiSpecPrimitiveType[];
	readonly externalLinks: readonly string[];
}

export function assertSafeUiSpecText(
	value: string | undefined,
	field: string,
	mode: "label" | "code" = "label",
): void {
	if (value === undefined) return;
	if (mode === "code") {
		if (CODE_XSS_RE.test(value)) throw new Error(`Unsafe HTML or script payload blocked in ${field}`);
		return;
	}
	if (HTML_TAG_RE.test(value) || DANGEROUS_URI_RE.test(value) || CSS_INJECT_RE.test(value)) {
		throw new Error(`Unsafe HTML, URI, or CSS payload blocked in ${field}`);
	}
}

export function assertSafeHref(href: string, field: string): void {
	if (URL_RAW_UNSAFE_RE.test(href) || !/^https:\/\//iu.test(href)) {
		throw new Error(`Only credential-free https:// URLs are allowed in ${field}`);
	}
	const authority = href.slice(8).split(/[/?#]/u, 1)[0] ?? "";
	if (!authority || authority.includes("@")) {
		throw new Error(`Only credential-free https:// URLs are allowed in ${field}`);
	}
	let parsed: URL;
	try {
		parsed = new URL(href);
	} catch {
		throw new Error(`Invalid URL in ${field}`);
	}
	if (parsed.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password) {
		throw new Error(`Only credential-free https:// URLs are allowed in ${field}`);
	}
}

function assertSafeOpenFilePath(rawPath: string, field: string): void {
	if (STRICT_CTRL_OR_NEWLINE_RE.test(rawPath)) {
		throw new Error(`Unsafe open_file path blocked in ${field}`);
	}
	const trimmed = rawPath.trim();
	const norm = trimmed.replaceAll("\\", "/");
	const segments = norm.split("/");
	const cleanedSegments = segments.map((seg) => seg.replace(/[. ]+$/u, ""));
	const cleanedNorm = cleanedSegments.join("/");
	if (
		!trimmed ||
		norm.startsWith("/") ||
		norm.startsWith("~") ||
		/^[a-zA-Z]:/u.test(norm) ||
		norm.includes(":") ||
		SCHEME_PREFIX_RE.test(norm) ||
		ENCODED_TRAVERSAL_RE.test(norm) ||
		segments.some((seg) => seg === "..") ||
		cleanedSegments.some((seg) => seg === ".." || WINDOWS_RESERVED_NAME_RE.test(seg)) ||
		SENSITIVE_REL_PATH_RE.test(norm) ||
		SENSITIVE_REL_PATH_RE.test(cleanedNorm)
	) {
		throw new Error(`Unsafe open_file path blocked in ${field}`);
	}
}

function isUnsafeSkillArgValue(raw: string): boolean {
	const norm = raw.replaceAll(/["']/gu, "").replaceAll("\\", "/");
	const segments = norm.split("/");
	const cleanedSegments = segments.map((seg) => seg.replace(/[. ]+$/u, ""));
	return (
		norm.startsWith("/") ||
		norm.startsWith("~") ||
		/^[a-zA-Z]:/u.test(norm) ||
		/^(?:file|javascript|vbscript|data):/iu.test(norm) ||
		segments.includes("..") ||
		cleanedSegments.includes("..") ||
		SENSITIVE_REL_PATH_RE.test(norm) ||
		SENSITIVE_REL_PATH_RE.test(cleanedSegments.join("/"))
	);
}

function assertSafeSkillArgs(args: string | undefined, field: string): void {
	if (args === undefined) return;
	if (
		STRICT_CTRL_OR_NEWLINE_RE.test(args) ||
		SKILL_ARGS_SHELL_RE.test(args) ||
		ENCODED_TRAVERSAL_RE.test(args)
	) {
		throw new Error(`Unsafe run_skill args blocked in ${field}`);
	}
	const tokens = args.trim().match(/"[^"]*"|'[^']*'|[^\s]+/gu) ?? [];
	for (const token of tokens) {
		const eqIdx = token.indexOf("=");
		const candidates = eqIdx > 0 ? [token, token.slice(eqIdx + 1)] : [token];
		if (candidates.some(isUnsafeSkillArgValue)) {
			throw new Error(`Unsafe run_skill path argument blocked in ${field}`);
		}
	}
	assertSafeUiSpecText(args, field, "code");
}

function validateActions(actions: Readonly<Record<string, UiSpecAction>> | undefined): void {
	if (!actions) return;
	const entries = Object.entries(actions);
	if (entries.length > MAX_UI_SPEC_ACTIONS) throw new Error(`Too many actions (max ${MAX_UI_SPEC_ACTIONS})`);
	for (const [id, action] of entries) {
		if (!ELEM_ID_RE.test(id)) throw new Error(`Invalid action id: ${id}`);
		if (action.kind === "send_prompt") {
			if (!action.prompt.trim()) throw new Error(`Blank prompt in actions.${id}`);
			assertSafeUiSpecText(action.prompt, `actions.${id}.prompt`, "code");
		} else if (action.kind === "open_file") {
			assertSafeOpenFilePath(action.path, `actions.${id}.path`);
		} else if (action.kind === "run_skill") {
			if (action.skillSlug.includes("..") || SCHEME_PREFIX_RE.test(action.skillSlug)) {
				throw new Error(`Unsafe skillSlug in actions.${id}`);
			}
			assertSafeSkillArgs(action.args, `actions.${id}.args`);
		} else if (action.kind === "copy_text") {
			if (!action.text.trim()) throw new Error(`Blank copy_text in actions.${id}`);
			assertSafeUiSpecText(action.text, `actions.${id}.text`, "code");
		}
	}
}

function childIdsOf(el: UiSpecElement): string[] {
	if (el.type === "Stack" || el.type === "Grid" || el.type === "Card") return [...(el.children ?? [])];
	if (el.type === "Tabs")
		return el.props.tabs.map((t) => t.elementId).filter((id): id is string => Boolean(id));
	return [];
}

function validateElementProps(id: string, el: UiSpecElement, actionIds: ReadonlySet<string>): void {
	if (el.type === "Card") {
		assertSafeUiSpecText(el.props?.title, `elements.${id}.title`);
		assertSafeUiSpecText(el.props?.subtitle, `elements.${id}.subtitle`);
	} else if (el.type === "Text") {
		if (!el.props.content.trim()) throw new Error(`Blank Text content in elements.${id}`);
		assertSafeUiSpecText(el.props.content, `elements.${id}.content`);
	} else if (el.type === "Metric") {
		for (const f of [el.props.label, el.props.value, el.props.unit, el.props.delta]) {
			assertSafeUiSpecText(f, `elements.${id}`);
		}
	} else if (el.type === "Badge" || el.type === "Divider") {
		assertSafeUiSpecText(el.props?.label, `elements.${id}.label`);
	} else if (el.type === "Table") {
		assertSafeUiSpecText(el.props.caption, `elements.${id}.caption`);
		for (const c of el.props.columns) assertSafeUiSpecText(c.label, `elements.${id}.columns`);
		for (const row of el.props.rows) {
			for (const [k, v] of Object.entries(row)) {
				if (typeof v === "string") assertSafeUiSpecText(v, `elements.${id}.rows.${k}`);
			}
		}
	} else if (el.type === "BarRow") {
		assertSafeUiSpecText(el.props.label, `elements.${id}.label`);
		assertSafeUiSpecText(el.props.displayValue, `elements.${id}.displayValue`);
		if (
			!Number.isFinite(el.props.value) ||
			(el.props.max !== undefined && (!Number.isFinite(el.props.max) || el.props.max <= 0))
		) {
			throw new Error(`Invalid numeric BarRow bounds in elements.${id}`);
		}
	} else if (el.type === "KeyValue") {
		for (const item of el.props.items) {
			assertSafeUiSpecText(item.key, `elements.${id}.items.key`);
			assertSafeUiSpecText(item.value, `elements.${id}.items.value`);
		}
	} else if (el.type === "Tabs") {
		for (const tab of el.props.tabs) assertSafeUiSpecText(tab.label, `elements.${id}.tabs`);
	} else if (el.type === "Button") {
		assertSafeUiSpecText(el.props.label, `elements.${id}.label`);
		if (!actionIds.has(el.props.actionId))
			throw new Error(`Unknown actionId "${el.props.actionId}" in elements.${id}`);
	} else if (el.type === "EmptyState") {
		assertSafeUiSpecText(el.props.title, `elements.${id}.title`);
		assertSafeUiSpecText(el.props.hint, `elements.${id}.hint`);
		assertSafeUiSpecText(el.props.actionLabel, `elements.${id}.actionLabel`);
		if (el.props.actionId && !actionIds.has(el.props.actionId)) {
			throw new Error(`Unknown actionId "${el.props.actionId}" in elements.${id}`);
		}
	} else if (el.type === "CodeBlock") {
		assertSafeUiSpecText(el.props.code, `elements.${id}.code`, "code");
		assertSafeUiSpecText(el.props.caption, `elements.${id}.caption`);
	} else if (el.type === "Link") {
		assertSafeUiSpecText(el.props.label, `elements.${id}.label`);
		assertSafeHref(el.props.href, `elements.${id}.href`);
	}
}

export function analyzeUiSpecGraph(spec: UiSpecV1): UiSpecGraphStats {
	const entries = Object.entries(spec.elements);
	if (entries.length === 0 || entries.length > MAX_UI_SPEC_NODES) {
		throw new Error(`Element count ${entries.length} out of bounds (1..${MAX_UI_SPEC_NODES})`);
	}
	if (!Object.hasOwn(spec.elements, spec.root)) throw new Error(`Missing root element "${spec.root}"`);
	const visiting = new Set<string>();
	const seenInTree = new Set<string>();
	const primitives = new Set<UiSpecPrimitiveType>();
	const links = new Set<string>();
	let maxDepth = 0;
	const walkTree = (id: string, depth: number): void => {
		if (depth > MAX_UI_SPEC_DEPTH) throw new Error(`UiSpec depth exceeded max ${MAX_UI_SPEC_DEPTH}`);
		if (visiting.has(id)) throw new Error(`Cycle detected in UiSpec elements at "${id}"`);
		if (seenInTree.has(id)) {
			throw new Error(`Duplicate or shared element reference "${id}" blocked (strict tree required)`);
		}
		const el = spec.elements[id];
		if (!el) throw new Error(`Missing child element "${id}"`);
		seenInTree.add(id);
		if (depth > maxDepth) maxDepth = depth;
		primitives.add(el.type);
		if (el.type === "Link") links.add(el.props.href);
		visiting.add(id);
		for (const childId of childIdsOf(el)) walkTree(childId, depth + 1);
		visiting.delete(id);
	};
	walkTree(spec.root, 1);
	const orphanDepth = new Map<string, number>();
	const walkOrphan = (id: string, depth: number): number => {
		if (depth > MAX_UI_SPEC_DEPTH) throw new Error(`UiSpec depth exceeded max ${MAX_UI_SPEC_DEPTH}`);
		if (visiting.has(id)) throw new Error(`Cycle detected in UiSpec elements at "${id}"`);
		const cached = orphanDepth.get(id);
		if (cached !== undefined) {
			if (depth + cached - 1 > MAX_UI_SPEC_DEPTH) {
				throw new Error(`UiSpec depth exceeded max ${MAX_UI_SPEC_DEPTH}`);
			}
			return cached;
		}
		const el = spec.elements[id];
		if (!el) throw new Error(`Missing child element "${id}"`);
		visiting.add(id);
		let sub = 1;
		for (const childId of childIdsOf(el)) {
			if (seenInTree.has(childId)) {
				throw new Error(`Duplicate or shared element reference "${childId}" blocked (strict tree required)`);
			}
			sub = Math.max(sub, 1 + walkOrphan(childId, depth + 1));
		}
		visiting.delete(id);
		orphanDepth.set(id, sub);
		return sub;
	};
	for (const id of Object.keys(spec.elements)) {
		if (!seenInTree.has(id)) walkOrphan(id, 1);
	}
	return {
		elementCount: entries.length,
		maxDepth,
		primitiveTypes: [...primitives],
		externalLinks: [...links],
	};
}

export function validateUiSpecV1(raw: unknown): UiSpecV1 {
	assertNoForbiddenKeys(raw, "uiSpec");
	const serialized = JSON.stringify(raw);
	if (!serialized || Buffer.byteLength(serialized, "utf8") > MAX_UI_SPEC_BYTES) {
		throw new Error(`UiSpec exceeds max byte budget (${MAX_UI_SPEC_BYTES} bytes)`);
	}
	if (!Value.Check(UiSpecV1Schema, raw)) {
		throw new Error("Invalid UiSpecV1: unknown primitive, unknown action, or schema violation");
	}
	scanHarnessText(raw, "uiSpec");
	const spec = raw as UiSpecV1;
	if (!isSafeViewId(spec.id)) throw new Error("Unsafe UiSpec id");
	if (!spec.title.trim()) throw new Error("UiSpec title must not be blank");
	assertSafeUiSpecText(spec.title, "uiSpec.title");
	assertSafeUiSpecText(spec.description, "uiSpec.description");
	assertSafeUiSpecText(spec.metadata?.author, "uiSpec.metadata.author");
	if (new Set(spec.mounts).size !== spec.mounts.length) throw new Error("Duplicate UiSpec mount slot");
	if (spec.state && Object.keys(spec.state).length > MAX_UI_SPEC_STATE_KEYS) {
		throw new Error(`Too many UiSpec state keys (max ${MAX_UI_SPEC_STATE_KEYS})`);
	}
	for (const [k, v] of Object.entries(spec.state ?? {})) {
		if (typeof v === "string") assertSafeUiSpecText(v, `uiSpec.state.${k}`);
	}
	validateActions(spec.actions);
	const actionIds = new Set(Object.keys(spec.actions ?? {}));
	for (const [id, el] of Object.entries(spec.elements)) validateElementProps(id, el, actionIds);
	analyzeUiSpecGraph(spec);
	return structuredClone(spec);
}
