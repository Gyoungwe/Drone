import { useEffect } from "react";
import { edgeGeom, nodeTone, quadPoint, zoomCamera } from "./geometry";
import { ensureStates, stepNode } from "./physics";
import { type GraphPhysics, placeNode, spawnRipple, syncEdges } from "./use-graph-physics";

/** 图谱挂载期间的逐帧循环、全局松手与滚轮缩放（三者都只在图谱视图里生效）。 */

interface Clock {
	t: number;
	pulse: number;
}

function prefersReducedMotion(): boolean {
	return (
		typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
	);
}

/** 弹簧推进：被拖动的节点不动，相连节点受牵引；其余朝目标回弹并微漂浮。 */
function stepAll(physics: GraphPhysics, tSec: number, drift: number): void {
	const { nodes, edges } = physics.latest.current;
	ensureStates(physics.states, nodes);
	const drag = physics.drag.current;
	const draggedId = drag?.type === "node" ? (drag.nodeId ?? null) : null;
	const dragged = draggedId ? (physics.states.get(draggedId) ?? null) : null;
	for (const n of nodes) {
		const st = physics.states.get(n.id);
		if (!st) continue;
		if (n.id === draggedId) {
			st.vx = 0;
			st.vy = 0;
			continue;
		}
		const coupled =
			draggedId &&
			edges.some((e) => (e.from === draggedId && e.to === n.id) || (e.to === draggedId && e.from === n.id));
		stepNode(st, tSec, drift, coupled ? dragged : null);
		placeNode(physics, n.id);
	}
	syncEdges(physics);
}

/** 激活边上的流动光珠：沿贝塞尔曲线匀速前进，相邻光珠错开相位。 */
function movePulses(physics: GraphPhysics, phase: number): void {
	const svg = physics.svgRef.current;
	if (!svg) return;
	const { nodes, edges, selectedId } = physics.latest.current;
	svg.querySelectorAll("[data-pulse-edge]").forEach((dot, idx) => {
		const edge = edges.find((e) => e.id === dot.getAttribute("data-pulse-edge"));
		const geom = edge ? edgeGeom(edge, nodes, physics.states, selectedId) : null;
		if (!geom) return;
		const pt = quadPoint(geom, (phase + idx * 0.23) % 1);
		dot.setAttribute("cx", pt.x.toFixed(1));
		dot.setAttribute("cy", pt.y.toFixed(1));
	});
}

function tick(physics: GraphPhysics, clock: Clock, reduced: boolean): void {
	clock.t += 0.016;
	if (!reduced) clock.pulse = (clock.pulse + 0.0062) % 1;
	if (physics.latest.current.physicsOn) stepAll(physics, clock.t, reduced ? 0 : 1);
	movePulses(physics, clock.pulse);
}

export function useSpringLoop(physics: GraphPhysics): void {
	useEffect(() => {
		const clock: Clock = { t: 0, pulse: 0 };
		const reduced = prefersReducedMotion();
		let raf = 0;
		const frame = () => {
			tick(physics, clock, reduced);
			raf = requestAnimationFrame(frame);
		};
		raf = requestAnimationFrame(frame);
		return () => cancelAnimationFrame(raf);
	}, [physics]);
}

/** 松手：结束拖动 / 平移；节点没被拖动过 = 轻点选中。 */
function releasePointer(physics: GraphPhysics): void {
	const finished = physics.drag.current;
	if (!finished) return;
	physics.drag.current = null;
	physics.setPanning(false);
	if (finished.type !== "node" || !finished.nodeId) return;
	const st = physics.states.get(finished.nodeId);
	if (st) {
		st.tx = st.x;
		st.ty = st.y;
	}
	if (finished.moved) return;
	const { nodes, onNodeTap } = physics.latest.current;
	onNodeTap(finished.nodeId);
	const node = nodes.find((n) => n.id === finished.nodeId);
	if (node && st) spawnRipple(physics, st.x, st.y, nodeTone(node));
}

export function usePointerRelease(physics: GraphPhysics): void {
	useEffect(() => {
		const onUp = () => releasePointer(physics);
		window.addEventListener("pointerup", onUp);
		return () => window.removeEventListener("pointerup", onUp);
	}, [physics]);
}

/** 滚轮缩放（原生非被动监听，才能拦下页面滚动）。 */
export function useWheelZoom(physics: GraphPhysics): void {
	useEffect(() => {
		const svg = physics.svgRef.current;
		if (!svg) return;
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			physics.setCam((cam) => zoomCamera(cam, e.deltaY < 0 ? 1.08 : 0.92));
		};
		svg.addEventListener("wheel", onWheel, { passive: false });
		return () => svg.removeEventListener("wheel", onWheel);
	}, [physics]);
}
