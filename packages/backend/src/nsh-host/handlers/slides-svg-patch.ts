import type { SlideElementOp } from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../types";
import { buildInsertedElementSvg, buildNativeGroupSvg } from "./slides-svg-builders";
import {
	allocateId,
	collectEditableNodes,
	diffSlideSvgElements,
	estimateNodeBbox,
	idPrefixForNode,
	inspectSlideSvg,
	numAttr,
	parseSvgViewBox,
} from "./slides-svg-inspect";
import {
	assertSafeSvgFragment,
	assertSafeSvgTree,
	assertSafeValue,
	escapeXmlAttr,
	escapeXmlText,
	NON_EDITABLE_CONTAINERS,
	parseSvgTree,
	type SvgNode,
	setAttrInOpenTag,
	stripTagPrefix,
	VALID_SEMANTIC_ROLES,
} from "./slides-svg-xml";

export { diffSlideSvgElements, inspectSlideSvg, parseSvgViewBox };

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

export function ensureStableElementIds(svg: string): { readonly svg: string; readonly changed: boolean } {
	const root = parseSvgTree(svg);
	if (!root) return { svg, changed: false };
	const used = new Set<string>();
	const gatherIds = (n: SvgNode) => {
		const id = n.attrs.get("id")?.value;
		if (id) used.add(id);
		for (const c of n.children) gatherIds(c);
	};
	gatherIds(root);
	const edits: Array<{ start: number; end: number; replacement: string }> = [];
	for (const node of collectEditableNodes(root)) {
		if (node.attrs.get("id")?.value) continue;
		const newId = allocateId(idPrefixForNode(node), used);
		const openTag = svg.slice(node.openStart, node.openEnd);
		edits.push({
			start: node.openStart,
			end: node.openEnd,
			replacement: setAttrInOpenTag(openTag, "id", newId),
		});
	}
	if (edits.length === 0) return { svg, changed: false };
	let out = svg;
	for (let i = edits.length - 1; i >= 0; i--) {
		const e = edits[i];
		if (e) out = `${out.slice(0, e.start)}${e.replacement}${out.slice(e.end)}`;
	}
	return { svg: out, changed: true };
}

function requireFinite(val: unknown, label: string): number {
	if (typeof val !== "number" || !Number.isFinite(val)) {
		fail("INVALID_ARGS", `${label} must be a finite number`);
	}
	return val;
}

function findNodeByIdOrPath(root: SvgNode, elementId: string): SvgNode | null {
	const walk = (n: SvgNode): SvgNode | null => {
		if (NON_EDITABLE_CONTAINERS.has(stripTagPrefix(n.tag))) return null;
		if (n !== root && (n.attrs.get("id")?.value === elementId || n.nodeIndexPath === elementId)) return n;
		for (const c of n.children) {
			const hit = walk(c);
			if (hit) return hit;
		}
		return null;
	};
	return walk(root);
}

function applyUpdateTextOp(
	svg: string,
	node: SvgNode,
	op: Extract<SlideElementOp, { op: "update_text" }>,
): string {
	if (node.selfClosing) fail("INVALID_OP", `Cannot update text on self-closing <${node.tag}>`);
	const openTag = svg.slice(node.openStart, node.openEnd);
	const closeTag = svg.slice(node.closeStart, node.closeEnd);
	if (op.runs && op.runs.length > 0) {
		const spans = op.runs
			.map((r) => {
				const attrs: string[] = [];
				if (r.bold) attrs.push('font-weight="bold"');
				if (r.italic) attrs.push('font-style="italic"');
				if (r.fill) {
					assertSafeValue(r.fill, "fill");
					attrs.push(`fill="${escapeXmlAttr(r.fill)}"`);
				}
				if (r.fontSize !== undefined) attrs.push(`font-size="${requireFinite(r.fontSize, "fontSize")}"`);
				const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
				return `<tspan${attrStr}>${escapeXmlText(r.text)}</tspan>`;
			})
			.join("");
		return `${svg.slice(0, node.openStart)}${openTag}${spans}${closeTag}${svg.slice(node.closeEnd)}`;
	}
	const tspans = node.children.filter((c) => c.tag.toLowerCase() === "tspan");
	const lines = op.text.split("\n");
	if (tspans.length > 0 && lines.length === tspans.length) {
		let out = svg;
		for (let i = tspans.length - 1; i >= 0; i--) {
			const ts = tspans[i];
			const line = lines[i] ?? "";
			if (ts && !ts.selfClosing) {
				out = `${out.slice(0, ts.openEnd)}${escapeXmlText(line)}${out.slice(ts.closeStart)}`;
			}
		}
		return out;
	}
	return `${svg.slice(0, node.openEnd)}${escapeXmlText(op.text)}${svg.slice(node.closeStart)}`;
}

function applyTransformOp(
	svg: string,
	node: SvgNode,
	op: Extract<SlideElementOp, { op: "transform" }>,
): string {
	let openTag = svg.slice(node.openStart, node.openEnd);
	const tag = node.tag.toLowerCase();
	const directGeom = tag === "rect" || tag === "image" || tag === "text";
	if (directGeom && !op.rotate) {
		const curX = numAttr(node, "x") ?? 0;
		const curY = numAttr(node, "y") ?? 0;
		if (op.x !== undefined) openTag = setAttrInOpenTag(openTag, "x", String(op.x));
		else if (op.dx !== undefined) openTag = setAttrInOpenTag(openTag, "x", String(curX + op.dx));
		if (op.y !== undefined) openTag = setAttrInOpenTag(openTag, "y", String(op.y));
		else if (op.dy !== undefined) openTag = setAttrInOpenTag(openTag, "y", String(curY + op.dy));
		if (op.width !== undefined && tag !== "text")
			openTag = setAttrInOpenTag(openTag, "width", String(op.width));
		if (op.height !== undefined && tag !== "text")
			openTag = setAttrInOpenTag(openTag, "height", String(op.height));
		return `${svg.slice(0, node.openStart)}${openTag}${svg.slice(node.openEnd)}`;
	}
	const parts: string[] = [];
	const tx = op.dx ?? (op.x !== undefined ? op.x - (numAttr(node, "x") ?? 0) : 0);
	const ty = op.dy ?? (op.y !== undefined ? op.y - (numAttr(node, "y") ?? 0) : 0);
	if (tx !== 0 || ty !== 0) parts.push(`translate(${tx} ${ty})`);
	if (op.rotate !== undefined && op.rotate !== 0) parts.push(`rotate(${op.rotate})`);
	if (parts.length > 0) openTag = setAttrInOpenTag(openTag, "transform", parts.join(" "));
	return `${svg.slice(0, node.openStart)}${openTag}${svg.slice(node.openEnd)}`;
}

function applyStyleOp(
	svg: string,
	node: SvgNode,
	op: Extract<SlideElementOp, { op: "update_style" }>,
): string {
	let openTag = svg.slice(node.openStart, node.openEnd);
	const mapping: ReadonlyArray<readonly [string, string | number | undefined]> = [
		["fill", op.fill],
		["stroke", op.stroke],
		["stroke-width", op.strokeWidth],
		["opacity", op.opacity],
		["font-size", op.fontSize],
		["font-family", op.fontFamily],
		["font-weight", op.fontWeight],
		["text-anchor", op.textAnchor],
		["rx", op.rx],
	];
	for (const [attr, val] of mapping) {
		if (val !== undefined) openTag = setAttrInOpenTag(openTag, attr, String(val));
	}
	return `${svg.slice(0, node.openStart)}${openTag}${svg.slice(node.openEnd)}`;
}

export function patchSlideSvg(
	inputSvg: string,
	ops: readonly SlideElementOp[],
): {
	readonly svg: string;
	readonly touchedElementIds: readonly string[];
	readonly warnings: readonly string[];
} {
	assertSafeSvgFragment(inputSvg);
	const initialRoot = parseSvgTree(inputSvg);
	if (initialRoot) assertSafeSvgTree(initialRoot);
	if (ops.length === 0) fail("INVALID_ARGS", "At least one SlideElementOp is required");
	let svg = ensureStableElementIds(inputSvg).svg;
	const touched = new Set<string>();
	const warnings: string[] = [];
	for (const op of ops) {
		const root = parseSvgTree(svg);
		if (!root) fail("INVALID_SVG", "Unable to parse SVG during patch");
		if (op.op === "insert") {
			const used = new Set<string>(
				root.children.map((c) => c.attrs.get("id")?.value).filter((x): x is string => Boolean(x)),
			);
			const id = op.elementId?.trim() || allocateId(`el_${op.kind.slice(0, 3)}`, used);
			const fragment = buildInsertedElementSvg(id, op.kind, op.bbox, op.props, op.nativeJson);
			assertSafeSvgFragment(fragment);
			svg = `${svg.slice(0, root.closeStart)}${fragment}\n${svg.slice(root.closeStart)}`;
			touched.add(id);
			continue;
		}
		const node = findNodeByIdOrPath(root, op.elementId);
		if (!node) fail("NOT_FOUND", `Element not found: ${op.elementId}`);
		const stableId = node.attrs.get("id")?.value ?? op.elementId;
		touched.add(stableId);
		if (op.op === "delete") {
			svg = `${svg.slice(0, node.openStart)}${svg.slice(node.closeEnd)}`;
		} else if (op.op === "update_text") {
			svg = applyUpdateTextOp(svg, node, op);
		} else if (op.op === "transform") {
			svg = applyTransformOp(svg, node, op);
		} else if (op.op === "update_style") {
			svg = applyStyleOp(svg, node, op);
		} else if (op.op === "update_native_payload") {
			const bbox = estimateNodeBbox(node);
			const replacement = buildNativeGroupSvg(stableId, op.kind, bbox, op.nativeJson);
			assertSafeSvgFragment(replacement);
			svg = `${svg.slice(0, node.openStart)}${replacement}${svg.slice(node.closeEnd)}`;
		} else if (op.op === "set_semantic_role") {
			if (op.role !== null && !VALID_SEMANTIC_ROLES.has(op.role)) {
				fail("INVALID_ARGS", `Unsupported semantic role: ${String(op.role)}`);
			}
			const openTag = setAttrInOpenTag(svg.slice(node.openStart, node.openEnd), "data-pptx-role", op.role);
			svg = `${svg.slice(0, node.openStart)}${openTag}${svg.slice(node.openEnd)}`;
		}
	}
	assertSafeSvgFragment(svg);
	const finalRoot = parseSvgTree(svg);
	if (finalRoot) {
		assertSafeSvgTree(finalRoot);
		const vb = parseSvgViewBox(finalRoot);
		for (const el of inspectSlideSvg(svg).elements) {
			if (!touched.has(el.id)) continue;
			if (
				el.bbox.x < vb.x - 10 ||
				el.bbox.y < vb.y - 10 ||
				el.bbox.x + el.bbox.w > vb.x + vb.w + 10 ||
				el.bbox.y + el.bbox.h > vb.y + vb.h + 10
			) {
				warnings.push(`Element '${el.id}' extends outside viewBox (${vb.w}x${vb.h})`);
			}
		}
	}
	return { svg, touchedElementIds: [...touched], warnings };
}
