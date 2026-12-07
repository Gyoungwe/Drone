import type { VaultSearchHitView } from "@drone/shared";
import { useCallback, useMemo, useState } from "react";
import { neighborSet } from "./geometry";
import { filterNodes, focusGraphNodes, mergeSearchDocs } from "./kn-mutations";
import type {
	CognitiveLayer,
	KbCategory,
	KbData,
	KbDocument,
	WikiFilter,
	WikiNode,
	WikiSubView,
} from "./types";
import { EMPTY_DATA } from "./vault-data";

/** 页面导航与选择状态（一个对象，`patch` 合并更新）。 */
export interface NavState {
	layer: CognitiveLayer;
	subView: WikiSubView;
	kbCat: KbCategory;
	wikiCat: WikiFilter;
	wikiTag: string;
	wikiExpandAll: boolean;
	query: string;
	selectedWikiId: string;
	hoveredWikiId: string | null;
	selectedDocId: string | null;
	selectedMemoryKey: string | null;
	readingDocId: string | null;
	highlight: boolean;
	comfort: boolean;
	readerZoom: number;
	linkMode: boolean;
	physicsOn: boolean;
	streaming: boolean;
}

export type NavPatch = Partial<NavState> | ((nav: NavState) => Partial<NavState>);

function initialNav(layer: CognitiveLayer): NavState {
	return {
		layer,
		subView: "graph",
		kbCat: "all",
		wikiCat: "wiki",
		wikiTag: "",
		wikiExpandAll: false,
		query: "",
		selectedWikiId: "",
		hoveredWikiId: null,
		selectedDocId: null,
		selectedMemoryKey: null,
		readingDocId: null,
		highlight: true,
		comfort: false,
		readerZoom: 100,
		linkMode: false,
		physicsOn: true,
		streaming: false,
	};
}

export function useKnState(initialLayer: CognitiveLayer) {
	const [data, setData] = useState<KbData>(EMPTY_DATA);
	const [nav, setNav] = useState<NavState>(() => initialNav(initialLayer));
	const patch = useCallback(
		(p: NavPatch) => setNav((prev) => ({ ...prev, ...(typeof p === "function" ? p(prev) : p) })),
		[],
	);
	return { data, setData, nav, patch };
}

/** 由数据与导航推出的列表与当前检视对象。 */
export interface KnDerived {
	docs: KbDocument[];
	/** 图谱当前渲染的节点（大图时自动聚焦 Hub + 1-hop 邻域，可展开全部）。 */
	nodes: WikiNode[];
	/** 分类与标签筛选后的完整 Wiki 节点列表（供目录视图与计数用）。 */
	filteredNodes: WikiNode[];
	/** 图谱聚焦模式下被折叠隐藏的节点数。 */
	hiddenGraphCount: number;
	visibleIds: Set<string>;
	focusId: string;
	neighbors: Set<string>;
	inspectedDoc: KbDocument | null;
	inspectedWiki: WikiNode | null;
	readingDoc: KbDocument | null;
}

const byId = <T extends { id: string }>(list: readonly T[], id: string | null) =>
	id ? (list.find((item) => item.id === id) ?? null) : null;

export function useKnDerived(
	data: KbData,
	nav: NavState,
	searchHits: readonly VaultSearchHitView[] | null = null,
): KnDerived {
	const q = nav.query.trim().toLowerCase();
	const activeHits = q ? searchHits : null;
	const docs = useMemo(
		() => mergeSearchDocs(data.docs, activeHits, nav.kbCat, q),
		[data.docs, activeHits, nav.kbCat, q],
	);
	const ftsHitPaths = useMemo(
		() => (activeHits ? new Set(activeHits.map((hit) => hit.path)) : null),
		[activeHits],
	);
	const filteredNodes = useMemo(
		() => filterNodes(data.nodes, q, nav.wikiCat, nav.wikiTag, ftsHitPaths),
		[data.nodes, q, nav.wikiCat, nav.wikiTag, ftsHitPaths],
	);
	const nodes = useMemo(
		() => focusGraphNodes(filteredNodes, data.edges, nav.selectedWikiId, nav.wikiExpandAll),
		[filteredNodes, data.edges, nav.selectedWikiId, nav.wikiExpandAll],
	);
	const visibleIds = useMemo(() => new Set(nodes.map((n) => n.id)), [nodes]);
	const focusId = nav.hoveredWikiId ?? nav.selectedWikiId;
	const neighbors = useMemo(() => neighborSet(data.edges, focusId), [data.edges, focusId]);
	return {
		docs,
		nodes,
		filteredNodes,
		hiddenGraphCount: Math.max(0, filteredNodes.length - nodes.length),
		visibleIds,
		focusId,
		neighbors,
		inspectedDoc: byId(docs, nav.selectedDocId) ?? byId(data.docs, nav.selectedDocId),
		inspectedWiki: byId(data.nodes, nav.selectedWikiId) ?? filteredNodes[0] ?? data.nodes[0] ?? null,
		readingDoc: byId(data.docs, nav.readingDocId) ?? byId(docs, nav.readingDocId),
	};
}
