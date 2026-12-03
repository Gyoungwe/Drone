import { useCallback, useMemo, useState } from "react";
import { neighborSet } from "./geometry";
import { filterDocs, filterNodes } from "./kn-mutations";
import type { CognitiveLayer, KbCategory, KbData, KbDocument, WikiNode, WikiSubView } from "./types";
import { EMPTY_DATA } from "./vault-data";

/** 页面导航与选择状态（一个对象，`patch` 合并更新）。 */
export interface NavState {
	layer: CognitiveLayer;
	subView: WikiSubView;
	kbCat: KbCategory;
	query: string;
	selectedWikiId: string;
	hoveredWikiId: string | null;
	selectedDocId: string | null;
	readingDocId: string | null;
	highlight: boolean;
	comfort: boolean;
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
		query: "",
		selectedWikiId: "",
		hoveredWikiId: null,
		selectedDocId: null,
		readingDocId: null,
		highlight: true,
		comfort: false,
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
	nodes: WikiNode[];
	visibleIds: Set<string>;
	focusId: string;
	neighbors: Set<string>;
	inspectedDoc: KbDocument | null;
	inspectedWiki: WikiNode | null;
	readingDoc: KbDocument | null;
}

const byId = <T extends { id: string }>(list: readonly T[], id: string | null) =>
	id ? (list.find((item) => item.id === id) ?? null) : null;

export function useKnDerived(data: KbData, nav: NavState): KnDerived {
	const q = nav.query.trim().toLowerCase();
	const docs = useMemo(() => filterDocs(data.docs, nav.kbCat, q), [data.docs, nav.kbCat, q]);
	const nodes = useMemo(() => filterNodes(data.nodes, q), [data.nodes, q]);
	const visibleIds = useMemo(() => new Set(nodes.map((n) => n.id)), [nodes]);
	const focusId = nav.hoveredWikiId ?? nav.selectedWikiId;
	const neighbors = useMemo(() => neighborSet(data.edges, focusId), [data.edges, focusId]);
	return {
		docs,
		nodes,
		visibleIds,
		focusId,
		neighbors,
		inspectedDoc: byId(data.docs, nav.selectedDocId),
		inspectedWiki: byId(data.nodes, nav.selectedWikiId) ?? data.nodes[0] ?? null,
		readingDoc: byId(data.docs, nav.readingDocId),
	};
}
