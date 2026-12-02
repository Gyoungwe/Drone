import type { BezierGeom, GraphCamera, Point, WikiEdge, WikiEdgeKind, WikiNode } from "./types";

/** 图谱纯几何：视口、节点半径与色调、二次贝塞尔边、证据弧、径向重排与缩放。 */

export const GRAPH_W = 760;
export const GRAPH_H = 430;
export const GRAPH_CENTER: Point = { x: 380, y: 215 };
export const IDENTITY_CAMERA: GraphCamera = { x: 0, y: 0, scale: 1 };

export function nodeRadius(node: WikiNode, focused: boolean): number {
	const base = node.tier === "hub" ? 24 : 16;
	return focused ? base + 3 : base;
}

/** 节点色调走语义 Token：质控决策 = warn，已固化 = ok，其余概念 = accent。 */
export function nodeTone(node: WikiNode): string {
	if (node.tone === "warn") return "var(--color-warn)";
	if (node.solidified) return "var(--color-ok)";
	return "var(--color-accent)";
}

export function neighborSet(edges: readonly WikiEdge[], nodeId: string): Set<string> {
	const set = new Set<string>([nodeId]);
	for (const e of edges) {
		if (e.from === nodeId) set.add(e.to);
		if (e.to === nodeId) set.add(e.from);
	}
	return set;
}

export function degreeOf(edges: readonly WikiEdge[], nodeId: string): number {
	return edges.filter((e) => e.from === nodeId || e.to === nodeId).length;
}

export function hasLink(edges: readonly WikiEdge[], a: string, b: string): boolean {
	return edges.some((e) => (e.from === a && e.to === b) || (e.from === b && e.to === a));
}

const fx = (n: number) => n.toFixed(1);

/** 两节点之间的二次贝塞尔边：起止点让出节点半径（终点多让 4px 给箭头），mx/my 为标签位置。 */
export function bezierEdge(
	a: Point,
	b: Point,
	curve: number | undefined,
	rA: number,
	rB: number,
): BezierGeom {
	const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
	const nx = -(b.y - a.y) / dist;
	const ny = (b.x - a.x) / dist;
	const off = typeof curve === "number" ? curve : 20;
	const cx = (a.x + b.x) / 2 + nx * off;
	const cy = (a.y + b.y) / 2 + ny * off;
	const dStart = Math.hypot(cx - a.x, cy - a.y) || 1;
	const sx = a.x + ((cx - a.x) / dStart) * (rA + 5);
	const sy = a.y + ((cy - a.y) / dStart) * (rA + 5);
	const dEnd = Math.hypot(b.x - cx, b.y - cy) || 1;
	const ex = b.x - ((b.x - cx) / dEnd) * (rB + 9);
	const ey = b.y - ((b.y - cy) / dEnd) * (rB + 9);
	const mx = 0.25 * sx + 0.5 * cx + 0.25 * ex;
	const my = 0.25 * sy + 0.5 * cy + 0.25 * ey;
	const d = `M ${fx(sx)} ${fx(sy)} Q ${fx(cx)} ${fx(cy)} ${fx(ex)} ${fx(ey)}`;
	return { d, sx, sy, cx, cy, ex, ey, mx, my };
}

export function quadPoint(geom: BezierGeom, t: number): Point {
	const mt = 1 - t;
	return {
		x: mt * mt * geom.sx + 2 * mt * t * geom.cx + t * t * geom.ex,
		y: mt * mt * geom.sy + 2 * mt * t * geom.cy + t * t * geom.ey,
	};
}

/** 主枢纽外圈的证据弧：从 12 点钟方向顺时针，占比夹在 12%–95%。 */
export function evidenceArc(radius: number, ratio: number): string {
	const clamped = Math.max(0.12, Math.min(0.95, ratio));
	const startA = -Math.PI / 2;
	const endA = startA + Math.PI * 2 * clamped;
	const x1 = Math.cos(startA) * radius;
	const y1 = Math.sin(startA) * radius;
	const x2 = Math.cos(endA) * radius;
	const y2 = Math.sin(endA) * radius;
	const large = clamped > 0.5 ? 1 : 0;
	return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${radius} ${radius} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
}

/** 边按位置表求几何；端点缺失返回 null。 */
export function edgeGeom(
	edge: WikiEdge,
	nodes: readonly WikiNode[],
	positions: ReadonlyMap<string, Point>,
	selectedId: string,
): BezierGeom | null {
	const a = nodes.find((n) => n.id === edge.from);
	const b = nodes.find((n) => n.id === edge.to);
	if (!a || !b) return null;
	const pA = positions.get(a.id) ?? a;
	const pB = positions.get(b.id) ?? b;
	return bezierEdge(
		pA,
		pB,
		edge.curve,
		nodeRadius(a, a.id === selectedId),
		nodeRadius(b, b.id === selectedId),
	);
}

export type ArrowTone = "ink" | "muted" | "warn" | "ok";

export interface EdgeStroke {
	stroke: string;
	arrow: ArrowTone;
	dash: string;
}

/** 边的线色 / 箭头 / 虚线：因果实线，证据虚线，质控琥珀点线，交付在激活时转绿。 */
export function edgeStroke(kind: WikiEdgeKind, active: boolean): EdgeStroke {
	const base: EdgeStroke = active
		? { stroke: "var(--color-ink)", arrow: "ink", dash: "" }
		: { stroke: "var(--color-border-strong)", arrow: "muted", dash: "" };
	if (kind === "evidence") return { ...base, dash: "5 4" };
	if (kind === "qc") {
		return { stroke: active ? "var(--color-warn)" : "var(--color-warn-border)", arrow: "warn", dash: "3 3" };
	}
	if (kind === "delivery" && active) return { ...base, stroke: "var(--color-ok)", arrow: "ok" };
	return base;
}

export function edgeLabelWidth(rel: string): number {
	return Math.max(44, rel.length * 10.5 + 12);
}

/** 径向聚焦：中心节点居中，邻居排内圈椭圆，其余排外圈椭圆。 */
export function radialTargets(nodes: readonly WikiNode[], edges: readonly WikiEdge[], centerId: string) {
	const { x: cx, y: cy } = GRAPH_CENTER;
	const near = neighborSet(edges, centerId);
	const inner = nodes.filter((n) => n.id !== centerId && near.has(n.id));
	const outer = nodes.filter((n) => n.id !== centerId && !near.has(n.id));
	const targets = new Map<string, Point>([[centerId, { x: cx, y: cy }]]);
	inner.forEach((n, i) => {
		const a = -Math.PI / 2 + (i / Math.max(1, inner.length)) * Math.PI * 2;
		targets.set(n.id, { x: Math.round(cx + Math.cos(a) * 168), y: Math.round(cy + Math.sin(a) * 124) });
	});
	outer.forEach((n, i) => {
		const a = Math.PI / 5 + (i / Math.max(1, outer.length)) * Math.PI * 2;
		targets.set(n.id, { x: Math.round(cx + Math.cos(a) * 290), y: Math.round(cy + Math.sin(a) * 165) });
	});
	return targets;
}

/** 新词条从锚点按角度弹出的落点，夹在画布安全区内。 */
export function spawnTarget(anchor: Point, angle: number): Point {
	return {
		x: Math.max(70, Math.min(690, Math.round(anchor.x + Math.cos(angle) * 145))),
		y: Math.max(60, Math.min(370, Math.round(anchor.y + Math.sin(angle) * 110))),
	};
}

/** 以画布中心为锚缩放，比例夹在 60%–185%。 */
export function zoomCamera(cam: GraphCamera, factor: number): GraphCamera {
	const scale = Math.max(0.6, Math.min(1.85, cam.scale * factor));
	const { x: cx, y: cy } = GRAPH_CENTER;
	return {
		x: cx - ((cx - cam.x) / cam.scale) * scale,
		y: cy - ((cy - cam.y) / cam.scale) * scale,
		scale,
	};
}

export interface ViewRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

/** 屏幕坐标 → 视口坐标（viewBox）→ 世界坐标（扣除相机平移缩放）。 */
export function clientToWorld(client: Point, rect: ViewRect, cam: GraphCamera): Point {
	const vx = ((client.x - rect.left) / (rect.width || GRAPH_W)) * GRAPH_W;
	const vy = ((client.y - rect.top) / (rect.height || GRAPH_H)) * GRAPH_H;
	return { x: (vx - cam.x) / cam.scale, y: (vy - cam.y) / cam.scale };
}

/** 连线草稿：从锚点到指针的一条上拱曲线。 */
export function draftPath(from: Point, to: Point): string {
	const mx = (from.x + to.x) / 2;
	const my = (from.y + to.y) / 2 - 22;
	return `M ${fx(from.x)} ${fx(from.y)} Q ${fx(mx)} ${fx(my)} ${fx(to.x)} ${fx(to.y)}`;
}

export function translate(p: Point): string {
	return `translate(${fx(p.x)}, ${fx(p.y)})`;
}
