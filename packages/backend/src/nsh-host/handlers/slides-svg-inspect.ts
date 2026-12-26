import type {
	SlideBbox,
	SlideElementDiff,
	SlideElementKind,
	SlideInspectedElement,
	SlideNativePayloadKind,
	SlideSemanticRole,
	SlideUserEditGuard,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../types";
import {
	classifyElementTier,
	extractNodeText,
	NON_EDITABLE_CONTAINERS,
	parseSvgTree,
	type SvgNode,
	VALID_SEMANTIC_ROLES,
} from "./slides-svg-xml";

export function numAttr(node: SvgNode, name: string): number | undefined {
	const raw = node.attrs.get(name)?.value;
	if (!raw) return undefined;
	const n = Number.parseFloat(raw);
	return Number.isFinite(n) ? n : undefined;
}

export function parseSvgViewBox(root: SvgNode): SlideBbox {
	const vb = root.attrs.get("viewBox")?.value;
	if (vb) {
		const parts = vb
			.trim()
			.split(/[\s,]+/u)
			.map(Number);
		if (parts.length === 4 && parts.every(Number.isFinite)) {
			return { x: parts[0] ?? 0, y: parts[1] ?? 0, w: parts[2] ?? 1280, h: parts[3] ?? 720 };
		}
	}
	return { x: 0, y: 0, w: numAttr(root, "width") ?? 1280, h: numAttr(root, "height") ?? 720 };
}

export function nativeKindOf(node: SvgNode): SlideNativePayloadKind | undefined {
	const raw = (
		node.attrs.get("data-pptx-replace-with")?.value ??
		node.attrs.get("data-pptx-native")?.value ??
		""
	)
		.trim()
		.toLowerCase();
	if (raw === "table" || raw === "chart" || raw === "formula") return raw;
	return undefined;
}

export function elementKindOf(node: SvgNode): SlideElementKind {
	const nativeKind = nativeKindOf(node);
	if (nativeKind) return nativeKind;
	const tag = node.tag.toLowerCase();
	if (tag === "text") return "text";
	if (tag === "image") return "image";
	if (tag === "line" || tag === "polyline") return "connector";
	if (tag === "rect" || tag === "circle" || tag === "ellipse" || tag === "polygon") return "shape";
	if (tag === "path") return "path";
	return "group";
}

export function estimateNodeBbox(node: SvgNode): SlideBbox {
	const dx = numAttr(node, "data-pptx-x");
	const dy = numAttr(node, "data-pptx-y");
	const dw = numAttr(node, "data-pptx-width");
	const dh = numAttr(node, "data-pptx-height");
	if (dx !== undefined && dy !== undefined && dw !== undefined && dh !== undefined) {
		return { x: dx, y: dy, w: dw, h: dh };
	}
	const tag = node.tag.toLowerCase();
	if (tag === "line") {
		const x1 = numAttr(node, "x1") ?? 0;
		const y1 = numAttr(node, "y1") ?? 0;
		const x2 = numAttr(node, "x2") ?? x1;
		const y2 = numAttr(node, "y2") ?? y1;
		return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
	}
	if (tag === "circle") {
		const cx = numAttr(node, "cx") ?? 0;
		const cy = numAttr(node, "cy") ?? 0;
		const r = numAttr(node, "r") ?? 0;
		return { x: cx - r, y: cy - r, w: r * 2, h: r * 2 };
	}
	if (tag === "ellipse") {
		const cx = numAttr(node, "cx") ?? 0;
		const cy = numAttr(node, "cy") ?? 0;
		const rx = numAttr(node, "rx") ?? 0;
		const ry = numAttr(node, "ry") ?? 0;
		return { x: cx - rx, y: cy - ry, w: rx * 2, h: ry * 2 };
	}
	const x = numAttr(node, "x") ?? 0;
	const y = numAttr(node, "y") ?? 0;
	const w = numAttr(node, "width") ?? (tag === "text" ? 240 : 0);
	const h = numAttr(node, "height") ?? (tag === "text" ? (numAttr(node, "font-size") ?? 24) * 1.3 : 0);
	return { x, y, w, h };
}

export function idPrefixForNode(node: SvgNode): string {
	switch (elementKindOf(node)) {
		case "text":
			return "el_t";
		case "shape":
			return "el_r";
		case "image":
			return "el_img";
		case "connector":
			return "el_c";
		case "table":
			return "el_tbl";
		case "chart":
			return "el_cht";
		case "formula":
			return "el_eq";
		case "path":
			return "el_p";
		default:
			return "el_g";
	}
}

export function allocateId(prefix: string, used: Set<string>): string {
	for (let i = 1; i < 10_000; i++) {
		const candidate = `${prefix}${String(i).padStart(2, "0")}`;
		if (!used.has(candidate)) {
			used.add(candidate);
			return candidate;
		}
	}
	return `${prefix}${Date.now()}`;
}

export function collectEditableNodes(root: SvgNode): SvgNode[] {
	return root.children.filter((c) => !NON_EDITABLE_CONTAINERS.has(c.tag.toLowerCase()));
}

function extractMetadataSummary(
	svg: string,
	node: SvgNode,
	nativeKind: SlideNativePayloadKind,
): string | undefined {
	const meta = node.children.find((c) => c.tag.toLowerCase() === "metadata");
	if (!meta || meta.selfClosing) return undefined;
	const raw = svg
		.slice(meta.openEnd, meta.closeStart)
		.replace(/^<!\[CDATA\[/u, "")
		.replace(/\]\]>$/u, "")
		.trim();
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (nativeKind === "chart") return `chart:${String(parsed.type ?? "unknown")}`;
		if (nativeKind === "table") {
			const rows = Array.isArray(parsed.rows) ? parsed.rows.length : 0;
			const cols = Array.isArray(parsed.columns) ? parsed.columns.length : 0;
			return `table:${cols}x${rows}`;
		}
		if (nativeKind === "formula") return `formula:${String(parsed.latex ?? "").slice(0, 60)}`;
	} catch {
		return `${nativeKind}:raw`;
	}
	return undefined;
}

export function inspectSlideSvg(
	svg: string,
	userGuard?: SlideUserEditGuard,
): {
	readonly viewBox: SlideBbox;
	readonly pageRole?: string;
	readonly elements: readonly SlideInspectedElement[];
} {
	const root = parseSvgTree(svg);
	if (!root) throw new NshHostError("INVALID_SVG", "Unable to parse root <svg> element");
	const viewBox = parseSvgViewBox(root);
	const pageRole = root.attrs.get("data-pptx-page-role")?.value;
	const used = new Set<string>();
	for (const c of root.children) {
		const id = c.attrs.get("id")?.value;
		if (id) used.add(id);
	}
	const elements: SlideInspectedElement[] = collectEditableNodes(root).map((node) => {
		const id = node.attrs.get("id")?.value || allocateId(idPrefixForNode(node), used);
		const nativeKind = nativeKindOf(node);
		const text = extractNodeText(svg, node);
		const roleRaw = node.attrs.get("data-pptx-role")?.value as SlideSemanticRole | undefined;
		const semanticRole = roleRaw && VALID_SEMANTIC_ROLES.has(roleRaw) ? roleRaw : undefined;
		const nativeSummary = nativeKind ? extractMetadataSummary(svg, node, nativeKind) : undefined;
		const lastEditedBy = userGuard?.touchedElements.includes(id) ? ("user" as const) : undefined;
		return {
			id,
			tag: node.tag,
			kind: elementKindOf(node),
			pptxTier: classifyElementTier(node.tag, nativeKind),
			bbox: estimateNodeBbox(node),
			nodeIndexPath: node.nodeIndexPath,
			...(text ? { text } : {}),
			...(node.attrs.get("fill")?.value ? { fill: node.attrs.get("fill")?.value } : {}),
			...(node.attrs.get("stroke")?.value ? { stroke: node.attrs.get("stroke")?.value } : {}),
			...(numAttr(node, "stroke-width") !== undefined ? { strokeWidth: numAttr(node, "stroke-width") } : {}),
			...(numAttr(node, "opacity") !== undefined ? { opacity: numAttr(node, "opacity") } : {}),
			...(numAttr(node, "font-size") !== undefined ? { fontSize: numAttr(node, "font-size") } : {}),
			...(node.attrs.get("font-family")?.value ? { fontFamily: node.attrs.get("font-family")?.value } : {}),
			...(node.attrs.get("font-weight")?.value ? { fontWeight: node.attrs.get("font-weight")?.value } : {}),
			...(node.attrs.get("text-anchor")?.value ? { textAnchor: node.attrs.get("text-anchor")?.value } : {}),
			...(semanticRole ? { semanticRole } : {}),
			...(nativeKind ? { nativePayloadKind: nativeKind } : {}),
			...(nativeSummary ? { nativePayloadSummary: nativeSummary } : {}),
			...(lastEditedBy ? { lastEditedBy } : {}),
		};
	});
	return { viewBox, ...(pageRole ? { pageRole } : {}), elements };
}

export function diffSlideSvgElements(fromSvg: string, toSvg: string): SlideElementDiff[] {
	const beforeList = inspectSlideSvg(fromSvg).elements;
	const afterList = inspectSlideSvg(toSvg).elements;
	const beforeMap = new Map(beforeList.map((e) => [e.id, e]));
	const afterMap = new Map(afterList.map((e) => [e.id, e]));
	const diffs: SlideElementDiff[] = [];
	for (const [id, b] of beforeMap) {
		const a = afterMap.get(id);
		if (!a) {
			diffs.push({ id, change: "removed", before: b.text ?? b.tag });
			continue;
		}
		if (b.text !== a.text) diffs.push({ id, change: "text", before: b.text, after: a.text });
		else if (JSON.stringify(b.bbox) !== JSON.stringify(a.bbox)) {
			diffs.push({ id, change: "geometry", before: JSON.stringify(b.bbox), after: JSON.stringify(a.bbox) });
		} else if (b.nativePayloadSummary !== a.nativePayloadSummary) {
			diffs.push({
				id,
				change: "native_payload",
				before: b.nativePayloadSummary,
				after: a.nativePayloadSummary,
			});
		} else if (
			b.fill !== a.fill ||
			b.stroke !== a.stroke ||
			b.fontSize !== a.fontSize ||
			b.opacity !== a.opacity
		) {
			diffs.push({ id, change: "style", before: b.fill ?? "", after: a.fill ?? "" });
		}
	}
	for (const [id, a] of afterMap) {
		if (!beforeMap.has(id)) diffs.push({ id, change: "added", after: a.text ?? a.tag });
	}
	return diffs;
}
