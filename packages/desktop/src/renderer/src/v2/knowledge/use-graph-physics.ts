import {
	type Dispatch,
	type MutableRefObject,
	type SetStateAction,
	useEffect,
	useRef,
	useState,
} from "react";
import { edgeGeom, IDENTITY_CAMERA, translate } from "./geometry";
import { ensureStates, type PhysicsMap } from "./physics";
import type { DragState, GraphCamera, WikiEdge, WikiNode } from "./types";

/**
 * 图谱的命令式物理与 SVG 引用：节点位置、拖动、相机都放在 ref 里，拖动 / 弹簧逐帧直接改 SVG 属性，
 * 不触发 React 重渲染。挂在页面根上，切换层级后位置仍保留（逐帧循环只在图谱挂载时运行）。
 */

/** 逐帧循环与全局指针监听读取的最新快照。 */
export interface GraphSnapshot {
	nodes: WikiNode[];
	edges: WikiEdge[];
	selectedId: string;
	physicsOn: boolean;
	/** 轻点节点（没拖动）= 选中词条并打一圈涟漪。 */
	onNodeTap: (id: string) => void;
}

/** 稳定引用（整个页面生命周期同一个对象），逐帧循环与指针处理只经它读写。 */
export interface GraphPhysics {
	svgRef: MutableRefObject<SVGSVGElement | null>;
	ripplesRef: MutableRefObject<SVGGElement | null>;
	draftRef: MutableRefObject<SVGPathElement | null>;
	states: PhysicsMap;
	drag: MutableRefObject<DragState | null>;
	latest: MutableRefObject<GraphSnapshot>;
	camRef: MutableRefObject<GraphCamera>;
	setCam: Dispatch<SetStateAction<GraphCamera>>;
	setPanning: Dispatch<SetStateAction<boolean>>;
}

export interface GraphPhysicsHandle {
	physics: GraphPhysics;
	cam: GraphCamera;
	panning: boolean;
}

export function useGraphPhysics(snapshot: GraphSnapshot): GraphPhysicsHandle {
	const svgRef = useRef<SVGSVGElement | null>(null);
	const ripplesRef = useRef<SVGGElement | null>(null);
	const draftRef = useRef<SVGPathElement | null>(null);
	const drag = useRef<DragState | null>(null);
	const latest = useRef(snapshot);
	latest.current = snapshot;
	const [cam, setCam] = useState<GraphCamera>(IDENTITY_CAMERA);
	const camRef = useRef(cam);
	camRef.current = cam;
	const [panning, setPanning] = useState(false);
	const [physics] = useState<GraphPhysics>(() => ({
		svgRef,
		ripplesRef,
		draftRef,
		states: new Map(),
		drag,
		latest,
		camRef,
		setCam,
		setPanning,
	}));
	useEffect(() => ensureStates(physics.states, snapshot.nodes), [physics, snapshot.nodes]);
	return { physics, cam, panning };
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** 在涟漪层上打一圈扩散细环（动画见 knowledge.css `.v2-kn-ripple`），播完自删。 */
export function spawnRipple(physics: GraphPhysics, x: number, y: number, stroke: string): void {
	const layer = physics.ripplesRef.current;
	if (!layer) return;
	const circle = document.createElementNS(SVG_NS, "circle");
	circle.setAttribute("cx", x.toFixed(1));
	circle.setAttribute("cy", y.toFixed(1));
	circle.setAttribute("r", "16");
	circle.setAttribute("stroke", stroke);
	circle.setAttribute("class", "v2-kn-ripple");
	layer.appendChild(circle);
	setTimeout(() => circle.remove(), 780);
}

/** 按当前物理位置改写一个节点的 transform。 */
export function placeNode(physics: GraphPhysics, id: string): void {
	const st = physics.states.get(id);
	const g = physics.svgRef.current?.querySelector(`[data-node-id="${id}"]`);
	if (st && g) g.setAttribute("transform", translate(st));
}

/** 按当前物理位置改写全部边的路径与标签位置。 */
export function syncEdges(physics: GraphPhysics): void {
	const svg = physics.svgRef.current;
	if (!svg) return;
	const { nodes, edges, selectedId } = physics.latest.current;
	for (const edge of edges) {
		const g = svg.querySelector(`[data-edge-id="${edge.id}"]`);
		const geom = g ? edgeGeom(edge, nodes, physics.states, selectedId) : null;
		if (!g || !geom) continue;
		g.querySelector(".v2-kn-edge-path")?.setAttribute("d", geom.d);
		g.querySelector(".v2-kn-edge-label")?.setAttribute("transform", translate({ x: geom.mx, y: geom.my }));
	}
}
