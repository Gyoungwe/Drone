import type { NodePhysicsState, Point, WikiNode } from "./types";

/** 弹簧物理纯逻辑：节点状态初始化与单帧推进（由 `use-spring-loop` 每帧调用）。 */

export type PhysicsMap = Map<string, NodePhysicsState>;

export function initialState(at: Point, index: number, target: Point = at): NodePhysicsState {
	return {
		x: at.x,
		y: at.y,
		tx: target.x,
		ty: target.y,
		vx: 0,
		vy: 0,
		phase: index * 1.15,
		origDragX: target.x,
		origDragY: target.y,
	};
}

/** 缺状态的节点按原始坐标补上（新节点由调用方先 seed，不会走到这里）。 */
export function ensureStates(map: PhysicsMap, nodes: readonly WikiNode[]): void {
	nodes.forEach((n, i) => {
		if (!map.has(n.id)) map.set(n.id, initialState(n, i));
	});
}

/** 被拖动节点的位移给相连节点一份弹性牵引（拖动起点 → 当前位置的 22%）。 */
function dragPull(st: NodePhysicsState, dragged: NodePhysicsState | null): Point {
	if (!dragged) return { x: 0, y: 0 };
	const pullX = (dragged.x - dragged.origDragX) * 0.22;
	const pullY = (dragged.y - dragged.origDragY) * 0.22;
	return { x: (st.tx + pullX - st.x) * 0.06, y: (st.ty + pullY - st.y) * 0.06 };
}

/**
 * 推进一帧：朝目标的弹簧力（0.085）+ 呼吸式微漂浮（`drift` = 0 时静止）+ 拖动牵引，阻尼 0.78。
 * `coupledDrag` 为与当前节点相连的被拖动节点状态。
 */
export function stepNode(
	st: NodePhysicsState,
	tSec: number,
	drift: number,
	coupledDrag: NodePhysicsState | null,
): void {
	const driftX = Math.sin(tSec * 1.15 + st.phase) * 2.2 * drift;
	const driftY = Math.cos(tSec * 0.92 + st.phase * 1.3) * 2.0 * drift;
	const pull = dragPull(st, coupledDrag);
	const fx = (st.tx + driftX - st.x) * 0.085 + pull.x;
	const fy = (st.ty + driftY - st.y) * 0.085 + pull.y;
	st.vx = (st.vx + fx) * 0.78;
	st.vy = (st.vy + fy) * 0.78;
	st.x += st.vx;
	st.y += st.vy;
}
