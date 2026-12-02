import { useT } from "../../i18n";
import {
	antExtract,
	citePassage,
	focusWiki,
	importDoc,
	type KnCtx,
	openReader,
	solidifyNode,
	switchLayer,
} from "./kn-actions";
import { addNode, createLink, radialFocus, toggleLinkMode, togglePhysics, zoomBy } from "./kn-graph-actions";
import type { CognitiveLayer, GraphCamera, KbData, KbDocument, WikiNode } from "./types";
import { type GraphPhysics, useGraphPhysics } from "./use-graph-physics";
import { type KnDerived, type NavPatch, type NavState, useKnDerived, useKnState } from "./use-kn-state";
import { type MemoryLayerData, useMemoryLayer } from "./use-memory-layer";

/** 页面组合根：数据 + 导航 + 推导 + 图谱物理 + 动作，整体交给各层组件。 */

export interface KnActions {
	switchLayer: (layer: CognitiveLayer) => void;
	openReader: (docId: string) => void;
	focusWiki: (wikiId: string, toWiki: boolean) => void;
	antExtract: (doc: KbDocument | undefined) => void;
	citePassage: (doc: KbDocument, passage: string) => void;
	solidifyNode: (node: WikiNode) => void;
	importDoc: () => void;
	createLink: (sourceId: string, targetId: string) => void;
	radialFocus: (centerId: string) => void;
	addNode: () => void;
	toggleLinkMode: () => void;
	togglePhysics: () => void;
	zoomBy: (factor: number) => void;
}

export interface KnView {
	data: KbData;
	nav: NavState;
	patch: (p: NavPatch) => void;
	derived: KnDerived;
	physics: GraphPhysics;
	cam: GraphCamera;
	panning: boolean;
	actions: KnActions;
	/** 记忆层的真实数据（宿主记忆接口）；知识库与 Wiki 仍是示例数据 */
	memory: MemoryLayerData;
}

function bindActions(ctx: KnCtx): KnActions {
	return {
		switchLayer: (layer) => switchLayer(ctx, layer),
		openReader: (docId) => openReader(ctx, docId),
		focusWiki: (wikiId, toWiki) => focusWiki(ctx, wikiId, toWiki),
		antExtract: (doc) => antExtract(ctx, doc),
		citePassage: (doc, passage) => citePassage(ctx, doc, passage),
		solidifyNode: (node) => solidifyNode(ctx, node),
		importDoc: () => importDoc(ctx),
		createLink: (sourceId, targetId) => createLink(ctx, sourceId, targetId),
		radialFocus: (centerId) => radialFocus(ctx, centerId),
		addNode: () => addNode(ctx),
		toggleLinkMode: () => toggleLinkMode(ctx),
		togglePhysics: () => togglePhysics(ctx),
		zoomBy: (factor) => zoomBy(ctx, factor),
	};
}

export function useKnView(initialLayer: CognitiveLayer): KnView {
	const t = useT();
	const { data, setData, nav, patch } = useKnState(initialLayer);
	const derived = useKnDerived(data, nav);
	const { physics, cam, panning } = useGraphPhysics({
		nodes: data.nodes,
		edges: data.edges,
		selectedId: nav.selectedWikiId,
		physicsOn: nav.physicsOn,
		onNodeTap: (id) => patch({ selectedDocId: null, selectedWikiId: id }),
	});
	const actions = bindActions({ data, setData, nav, patch, physics, t });
	const memory = useMemoryLayer();
	return { data, nav, patch, derived, physics, cam, panning, actions, memory };
}
