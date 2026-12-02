import type { PointerEvent as ReactPointerEvent } from "react";
import { clientToWorld, draftPath, GRAPH_H, GRAPH_W } from "./geometry";
import type { WikiNode } from "./types";
import { type GraphPhysics, placeNode, syncEdges } from "./use-graph-physics";
import type { KnView } from "./use-kn-view";

/** 图谱指针交互：空白处按下 = 平移（连线模式下 = 退出），节点按下 = 拖动或建链，移动 = 拖动 / 平移 / 连线草稿。 */

export function onCanvasPointerDown(view: KnView, e: ReactPointerEvent<SVGSVGElement>): void {
	if (e.target instanceof Element && e.target.closest(".v2-kn-node")) return;
	if (view.nav.linkMode) {
		view.patch({ linkMode: false });
		return;
	}
	const { physics } = view;
	physics.drag.current = {
		type: "pan",
		startClientX: e.clientX,
		startClientY: e.clientY,
		origX: physics.camRef.current.x,
		origY: physics.camRef.current.y,
		moved: false,
	};
	physics.setPanning(true);
}

export function onNodePointerDown(view: KnView, node: WikiNode, e: ReactPointerEvent<SVGGElement>): void {
	e.stopPropagation();
	if (view.nav.linkMode || e.shiftKey) {
		view.actions.createLink(view.nav.selectedWikiId, node.id);
		return;
	}
	const st = view.physics.states.get(node.id);
	const start = st ?? node;
	if (st) {
		st.origDragX = start.x;
		st.origDragY = start.y;
	}
	view.physics.drag.current = {
		type: "node",
		nodeId: node.id,
		startClientX: e.clientX,
		startClientY: e.clientY,
		origX: start.x,
		origY: start.y,
		moved: false,
	};
}

/** 连线模式：从选中词条到指针画一条虚线草稿。 */
function drawDraft(view: KnView, svg: SVGSVGElement, client: { x: number; y: number }): void {
	const draft = view.physics.draftRef.current;
	const anchor = view.data.nodes.find((n) => n.id === view.nav.selectedWikiId);
	if (!draft || !anchor) return;
	const from = view.physics.states.get(anchor.id) ?? anchor;
	const to = clientToWorld(client, svg.getBoundingClientRect(), view.physics.camRef.current);
	draft.setAttribute("d", draftPath(from, to));
}

function dragNode(
	physics: GraphPhysics,
	id: string,
	origin: { x: number; y: number },
	delta: { x: number; y: number },
) {
	const st = physics.states.get(id);
	if (!st) return;
	const scale = physics.camRef.current.scale;
	st.x = origin.x + delta.x / scale;
	st.y = origin.y + delta.y / scale;
	st.tx = st.x;
	st.ty = st.y;
	placeNode(physics, id);
	syncEdges(physics);
}

export function onCanvasPointerMove(view: KnView, e: ReactPointerEvent<SVGSVGElement>): void {
	const { physics } = view;
	const svg = physics.svgRef.current;
	if (!svg) return;
	if (view.nav.linkMode) drawDraft(view, svg, { x: e.clientX, y: e.clientY });
	const drag = physics.drag.current;
	if (!drag) return;
	const rect = svg.getBoundingClientRect();
	const dxPx = e.clientX - drag.startClientX;
	const dyPx = e.clientY - drag.startClientY;
	if (Math.hypot(dxPx, dyPx) > 3) drag.moved = true;
	const delta = {
		x: dxPx * (GRAPH_W / (rect.width || GRAPH_W)),
		y: dyPx * (GRAPH_H / (rect.height || GRAPH_H)),
	};
	if (drag.type === "node" && drag.nodeId) {
		dragNode(physics, drag.nodeId, { x: drag.origX, y: drag.origY }, delta);
		return;
	}
	if (drag.type === "pan") {
		physics.setCam((cam) => ({ ...cam, x: drag.origX + delta.x, y: drag.origY + delta.y }));
	}
}
