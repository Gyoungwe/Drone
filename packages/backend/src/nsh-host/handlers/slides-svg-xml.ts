import type {
	SlideNativePayloadKind,
	SlidePptxTier,
	SlideSemanticRole,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../types";

export interface SvgAttrSpan {
	readonly name: string;
	readonly value: string;
	readonly start: number;
	readonly end: number;
}

export interface SvgNode {
	readonly tag: string;
	readonly attrs: ReadonlyMap<string, SvgAttrSpan>;
	readonly openStart: number;
	readonly openEnd: number;
	readonly closeStart: number;
	readonly closeEnd: number;
	readonly selfClosing: boolean;
	readonly depth: number;
	readonly nodeIndexPath: string;
	readonly children: SvgNode[];
}

export const NON_EDITABLE_CONTAINERS = new Set([
	"defs",
	"clippath",
	"lineargradient",
	"radialgradient",
	"pattern",
	"filter",
	"style",
	"metadata",
	"title",
	"desc",
	"mask",
	"marker",
]);

export const FORBIDDEN_SVG_TAGS = new Set([
	"script",
	"foreignobject",
	"animate",
	"animatemotion",
	"animatetransform",
	"set",
	"iframe",
	"object",
	"embed",
]);

export const FORBIDDEN_CHART_TYPES = new Set([
	"area3d",
	"bar3d",
	"column3d",
	"line3d",
	"pie3d",
	"surface",
	"map",
	"heatmap",
	"bullet",
	"gantt",
]);

export const VALID_SEMANTIC_ROLES = new Set<SlideSemanticRole>([
	"header",
	"footer",
	"page-number",
	"logo",
	"background",
	"chrome",
	"decoration",
	"watermark",
]);

const FORBIDDEN_URI_RE = /(?:javascript\s*:|vbscript\s*:|data\s*:\s*text\/html)/iu;
const EVENT_ATTR_RE = /\bon[a-z]+\s*=/iu;
const FORBIDDEN_TAG_RE =
	/<\s*\/?\s*(?:[a-z0-9_-]+\s*:\s*)?(?:script|foreignobject|animate|animatemotion|animatetransform|set|iframe|object|embed)\b/iu;

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

export function stripTagPrefix(tag: string): string {
	const idx = tag.indexOf(":");
	return (idx >= 0 ? tag.slice(idx + 1) : tag).trim().toLowerCase();
}

export function escapeXmlAttr(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

export function escapeXmlText(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function decodeXmlEntities(value: string): string {
	return value
		.replaceAll(/&#x([0-9a-f]+);?/giu, (m, hex: string) => {
			const cp = Number.parseInt(hex, 16);
			return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
		})
		.replaceAll(/&#(\d+);?/gu, (m, dec: string) => {
			const cp = Number.parseInt(dec, 10);
			return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
		})
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&apos;", "'")
		.replaceAll("&colon;", ":")
		.replaceAll("&tab;", "\t")
		.replaceAll("&newline;", "\n")
		.replaceAll("&amp;", "&");
}

export const unescapeXml = decodeXmlEntities;

function normalizeForUriCheck(value: string): string {
	return decodeXmlEntities(decodeXmlEntities(value)).replaceAll(/[\p{Cc}\s]+/gu, "");
}

export function assertSafeValue(value: string, label: string): void {
	const decoded = decodeXmlEntities(decodeXmlEntities(value));
	if (
		FORBIDDEN_URI_RE.test(decoded) ||
		FORBIDDEN_URI_RE.test(normalizeForUriCheck(value)) ||
		FORBIDDEN_TAG_RE.test(decoded)
	) {
		fail("UNSAFE_SVG", `Disallowed content in ${label}`);
	}
}

export function assertSafeSvgFragment(fragment: string): void {
	const decoded = decodeXmlEntities(fragment);
	if (FORBIDDEN_TAG_RE.test(fragment) || FORBIDDEN_TAG_RE.test(decoded)) {
		fail("UNSAFE_SVG", "SVG contains forbidden tag (<script>, <foreignObject>, <animate*>, or <set>)");
	}
	if (EVENT_ATTR_RE.test(fragment) || EVENT_ATTR_RE.test(decoded)) {
		fail("UNSAFE_SVG", "SVG contains forbidden inline event handler attribute");
	}
	if (
		FORBIDDEN_URI_RE.test(fragment) ||
		FORBIDDEN_URI_RE.test(decoded) ||
		FORBIDDEN_URI_RE.test(normalizeForUriCheck(fragment))
	) {
		fail("UNSAFE_SVG", "SVG contains forbidden URI scheme");
	}
}

export function assertSafeSvgTree(root: SvgNode): void {
	const walk = (node: SvgNode) => {
		if (FORBIDDEN_SVG_TAGS.has(stripTagPrefix(node.tag)))
			fail("UNSAFE_SVG", `SVG contains forbidden tag <${node.tag}>`);
		for (const [attrName, span] of node.attrs) {
			const lower = attrName.toLowerCase();
			if (/^on[a-z]+$/u.test(lower)) fail("UNSAFE_SVG", `SVG contains forbidden event attribute ${attrName}`);
			if (lower === "href" || lower.endsWith(":href")) assertSafeValue(span.value, attrName);
		}
		for (const child of node.children) walk(child);
	};
	walk(root);
}

function parseAttributes(src: string, start: number, end: number): Map<string, SvgAttrSpan> {
	const attrs = new Map<string, SvgAttrSpan>();
	let i = start;
	while (i < end) {
		while (i < end && /\s/u.test(src[i] ?? "")) i++;
		if (i >= end) break;
		const nameStart = i;
		while (i < end && !/[\s=/>]/u.test(src[i] ?? "")) i++;
		const name = src.slice(nameStart, i);
		if (!name) break;
		while (i < end && /\s/u.test(src[i] ?? "")) i++;
		if (src[i] !== "=") {
			attrs.set(name, { name, value: "", start: nameStart, end: i });
			continue;
		}
		i++;
		while (i < end && /\s/u.test(src[i] ?? "")) i++;
		const quote = src[i];
		let value = "";
		if (quote === '"' || quote === "'") {
			i++;
			const valStart = i;
			const closeQ = src.indexOf(quote, i);
			const valEnd = closeQ >= 0 && closeQ < end ? closeQ : end;
			value = unescapeXml(src.slice(valStart, valEnd));
			i = valEnd + 1;
		} else {
			const valStart = i;
			while (i < end && !/[\s/>]/u.test(src[i] ?? "")) i++;
			value = unescapeXml(src.slice(valStart, i));
		}
		attrs.set(name, { name, value, start: nameStart, end: i });
	}
	return attrs;
}

function findTagClose(src: string, start: number): number {
	let quote: string | null = null;
	for (let i = start; i < src.length; i++) {
		const ch = src[i];
		if (quote) {
			if (ch === quote) quote = null;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === ">") {
			return i;
		}
	}
	return -1;
}

interface MutableSvgNode {
	tag: string;
	attrs: Map<string, SvgAttrSpan>;
	openStart: number;
	openEnd: number;
	closeStart: number;
	closeEnd: number;
	selfClosing: boolean;
	depth: number;
	nodeIndexPath: string;
	children: MutableSvgNode[];
}

export function parseSvgTree(svg: string): SvgNode | null {
	const stack: MutableSvgNode[] = [];
	let root: MutableSvgNode | null = null;
	let i = 0;
	while (i < svg.length) {
		const lt = svg.indexOf("<", i);
		if (lt < 0) break;
		if (svg.startsWith("<!--", lt)) {
			const end = svg.indexOf("-->", lt + 4);
			i = end >= 0 ? end + 3 : svg.length;
			continue;
		}
		if (svg.startsWith("<![CDATA[", lt)) {
			const end = svg.indexOf("]]>", lt + 9);
			i = end >= 0 ? end + 3 : svg.length;
			continue;
		}
		if (svg.startsWith("<?", lt) || svg.startsWith("<!", lt)) {
			const end = svg.indexOf(">", lt + 2);
			i = end >= 0 ? end + 1 : svg.length;
			continue;
		}
		const gt = findTagClose(svg, lt + 1);
		if (gt < 0) break;
		if (svg[lt + 1] === "/") {
			const closeTag = svg.slice(lt + 2, gt).trim();
			for (let s = stack.length - 1; s >= 0; s--) {
				if (stack[s]?.tag === closeTag) {
					const popped = stack[s];
					if (popped) {
						popped.closeStart = lt;
						popped.closeEnd = gt + 1;
					}
					stack.length = s;
					break;
				}
			}
			i = gt + 1;
			continue;
		}
		const selfClosing = svg[gt - 1] === "/";
		const headerEnd = selfClosing ? gt - 1 : gt;
		let nameEnd = lt + 1;
		while (nameEnd < headerEnd && !/[\s/>]/u.test(svg[nameEnd] ?? "")) nameEnd++;
		const tag = svg.slice(lt + 1, nameEnd);
		const parent = stack.at(-1);
		const childIdx = parent ? parent.children.length : 0;
		const path = parent ? `${parent.nodeIndexPath}/${childIdx}` : tag;
		const node: MutableSvgNode = {
			tag,
			attrs: parseAttributes(svg, nameEnd, headerEnd),
			openStart: lt,
			openEnd: gt + 1,
			closeStart: gt + 1,
			closeEnd: gt + 1,
			selfClosing,
			depth: stack.length,
			nodeIndexPath: path,
			children: [],
		};
		if (parent) parent.children.push(node);
		else if (tag.toLowerCase() === "svg") root = node;
		if (!selfClosing) stack.push(node);
		i = gt + 1;
	}
	return root;
}

export function setAttrInOpenTag(openTag: string, name: string, value: string | null): string {
	const selfClosing = openTag.endsWith("/>");
	const bodyEnd = selfClosing ? openTag.length - 2 : openTag.length - 1;
	const nameEnd = openTag.search(/[\s/>]/u);
	if (nameEnd < 0) return openTag;
	const attrs = parseAttributes(openTag, nameEnd, bodyEnd);
	const existing = attrs.get(name);
	if (value === null) {
		if (!existing) return openTag;
		const before = openTag.slice(0, existing.start).replace(/[ \t]+$/u, "");
		const after = openTag.slice(existing.end);
		return `${before}${after}`;
	}
	assertSafeValue(value, name);
	const rendered = `${name}="${escapeXmlAttr(value)}"`;
	if (existing) {
		return `${openTag.slice(0, existing.start)}${rendered}${openTag.slice(existing.end)}`;
	}
	const tail = selfClosing ? "/>" : ">";
	return `${openTag.slice(0, bodyEnd)} ${rendered}${tail}`;
}

export function extractNodeText(svg: string, node: SvgNode): string {
	if (node.selfClosing) return "";
	let inner = svg.slice(node.openEnd, node.closeStart);
	inner = inner.replaceAll(/<metadata\b[\s\S]*?<\/metadata>/giu, "");
	inner = inner.replaceAll(/<!--[\s\S]*?-->/gu, "");
	inner = inner.replaceAll(/<[^>]+>/gu, " ");
	return unescapeXml(inner).replaceAll(/\s+/gu, " ").trim();
}

export function classifyElementTier(tag: string, nativeKind?: SlideNativePayloadKind): SlidePptxTier {
	const lower = stripTagPrefix(tag);
	if (FORBIDDEN_SVG_TAGS.has(lower)) return 3;
	if (nativeKind) return 1;
	if (["text", "rect", "circle", "ellipse", "polygon", "line", "polyline", "image"].includes(lower)) {
		return 1;
	}
	return 2;
}
