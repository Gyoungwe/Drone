import { GRAPH_CENTER, hasLink, IDENTITY_CAMERA, radialTargets, spawnTarget, zoomCamera } from "./geometry";
import { type KnCtx, knToast, uid } from "./kn-actions";
import { withLink, withNode } from "./kn-mutations";
import { initialState } from "./physics";
import type { WikiEdge, WikiNode } from "./types";
import { placeNode, spawnRipple, syncEdges } from "./use-graph-physics";

const SAMPLE_COPY = {
	newNodeNames: ["CXCL13+ 生态位", "Tcf7 祖细胞亚群", "抗 PD-1 响应特征", "空间邻域评分"],
	newNodeKind: "新抽取概念",
	newNodeSummary: (anchor: string) =>
		`由研究者基于 [[${anchor}]] 延伸建立的新科研概念词条，可在右侧补充文献依据或固化为项目记忆。`,
	newNodeRel: "延伸假说",
	linkRel: "机制关联",
};

/** 图谱动作：建链、径向聚焦重排、新词条弹出、连线模式 / 物理开关与缩放。 */

export function createLink(ctx: KnCtx, sourceId: string, targetId: string): void {
	if (!sourceId || !targetId || sourceId === targetId) return;
	if (hasLink(ctx.data.edges, sourceId, targetId)) {
		knToast("linkExists");
		return;
	}
	const a = ctx.data.nodes.find((n) => n.id === sourceId);
	const b = ctx.data.nodes.find((n) => n.id === targetId);
	if (!a || !b) return;
	const edge: WikiEdge = {
		id: uid("e"),
		from: sourceId,
		to: targetId,
		rel: SAMPLE_COPY.linkRel,
		kind: "causal",
		curve: 22,
	};
	ctx.setData((data) => withLink(data, edge));
	ctx.patch({ linkMode: false });
	const at = ctx.physics.states.get(targetId) ?? b;
	spawnRipple(ctx.physics, at.x, at.y, "var(--color-ok)");
	knToast("linked", `[[${a.slug}]] ↔ [[${b.slug}]]`);
}

/** 以选中词条为中心径向重排；物理关闭时直接落位并重画。 */
export function radialFocus(ctx: KnCtx, centerId: string): void {
	const center = ctx.data.nodes.find((n) => n.id === centerId);
	if (!center) return;
	const snap = !ctx.nav.physicsOn;
	for (const [id, target] of radialTargets(ctx.data.nodes, ctx.data.edges, centerId)) {
		const st = ctx.physics.states.get(id);
		if (!st) continue;
		st.tx = target.x;
		st.ty = target.y;
		if (snap) {
			st.x = target.x;
			st.y = target.y;
			placeNode(ctx.physics, id);
		}
	}
	if (snap) syncEdges(ctx.physics);
	ctx.physics.setCam(IDENTITY_CAMERA);
	spawnRipple(ctx.physics, GRAPH_CENTER.x, GRAPH_CENTER.y, "var(--color-ok)");
	knToast("focused", `[[${center.slug}]]`);
}

function newNodeFor(anchor: WikiNode, id: string, slug: string, at: { x: number; y: number }): WikiNode {
	return {
		id,
		slug,
		kind: SAMPLE_COPY.newNodeKind,
		tier: "satellite",
		tone: "accent",
		x: at.x,
		y: at.y,
		summary: SAMPLE_COPY.newNodeSummary(anchor.slug),
		relatedIds: [anchor.id],
		docIds: anchor.docIds.slice(0, 1),
		memoryIds: [],
		solidified: false,
	};
}

/** 新词条从选中词条处生成，再弹簧弹向随机方向的落点。 */
export function addNode(ctx: KnCtx): void {
	const { nodes } = ctx.data;
	const anchor = nodes.find((n) => n.id === ctx.nav.selectedWikiId) ?? nodes[0];
	if (!anchor) return;
	const from = ctx.physics.states.get(anchor.id) ?? anchor;
	const target = spawnTarget(from, Math.random() * Math.PI * 2);
	const names = SAMPLE_COPY.newNodeNames;
	const slug = names[nodes.length % names.length] ?? SAMPLE_COPY.newNodeKind;
	const node = newNodeFor(anchor, uid("w"), slug, from);
	const edge: WikiEdge = {
		id: uid("e"),
		from: anchor.id,
		to: node.id,
		rel: SAMPLE_COPY.newNodeRel,
		kind: "evidence",
		curve: 20,
	};
	ctx.physics.states.set(node.id, initialState(from, nodes.length, target));
	ctx.setData((data) => withNode(data, node, edge));
	ctx.patch({ selectedDocId: null, selectedWikiId: node.id });
	setTimeout(() => spawnRipple(ctx.physics, target.x, target.y, "var(--color-accent)"), 30);
	knToast("nodeAdded", `[[${slug}]]`);
}

export function toggleLinkMode(ctx: KnCtx): void {
	const next = !ctx.nav.linkMode;
	ctx.patch({ linkMode: next });
	if (next) knToast("linkModeOn", ctx.t("memoryPage.v2.toast.linkModeHint"));
}

export function togglePhysics(ctx: KnCtx): void {
	const next = !ctx.nav.physicsOn;
	ctx.patch({ physicsOn: next });
	knToast(next ? "physicsOn" : "physicsOff");
}

export function zoomBy(ctx: KnCtx, factor: number): void {
	ctx.physics.setCam((cam) => zoomCamera(cam, factor));
}
