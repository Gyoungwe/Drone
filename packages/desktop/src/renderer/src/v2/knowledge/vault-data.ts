import type {
	VaultGraphView,
	VaultNoteReadView,
	VaultNoteView,
	VaultOverviewView,
	VaultRecentView,
} from "@drone/shared";
import type { KbData, KbDocument, ReaderSection, WikiEdge, WikiNode } from "./types";

/**
 * pi-knowledge 读话题的视图模型 → 工作台三层数据（纯函数）。知识库 = 最近笔记（按类目合并去重），
 * Wiki = 笔记链接图（节点即笔记，路径作 id），记忆由宿主记忆接口另供。
 */

export const EMPTY_DATA: KbData = { docs: [], nodes: [], edges: [], memories: [] };

const CENTER = { x: 385, y: 230 };

export function docFromNote(note: VaultNoteView, inGraph: boolean): KbDocument {
	return {
		id: note.path,
		ext: "MD",
		title: note.title || note.path,
		meta: `${note.kind} · ${note.path}`,
		wikiIds: inGraph ? [note.path] : [],
		memoryIds: [],
		excerpt: "",
	};
}

function uniqueNotes(overview: VaultOverviewView, recent: VaultRecentView | null): VaultNoteView[] {
	const seen = new Map<string, VaultNoteView>();
	for (const note of [...Object.values(recent?.groups ?? {}).flat(), ...overview.recentNotes])
		if (!seen.has(note.path)) seen.set(note.path, note);
	return [...seen.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

/** 初始位置排成一圈（度数高的在内圈），弹簧物理随后自行舒展。 */
function nodesFromGraph(graph: VaultGraphView, docIds: ReadonlySet<string>): WikiNode[] {
	const related = new Map<string, string[]>();
	for (const edge of graph.edges) {
		related.set(edge.source, [...(related.get(edge.source) ?? []), edge.target]);
		related.set(edge.target, [...(related.get(edge.target) ?? []), edge.source]);
	}
	const sorted = [...graph.nodes].sort((a, b) => b.degree - a.degree);
	const hubCut = sorted[Math.min(2, sorted.length - 1)]?.degree ?? 0;
	return sorted.map((node, index) => {
		const hub = node.degree > 0 && node.degree >= hubCut;
		const angle = (index / Math.max(sorted.length, 1)) * Math.PI * 2;
		const radius = hub ? 90 : 170;
		return {
			id: node.path,
			slug: node.title || node.path,
			kind: node.kind,
			tier: hub ? "hub" : "satellite",
			tone: "ok",
			x: Math.round(CENTER.x + Math.cos(angle) * radius * 1.5),
			y: Math.round(CENTER.y + Math.sin(angle) * radius * 0.8),
			summary: node.path,
			relatedIds: related.get(node.path) ?? [],
			docIds: docIds.has(node.path) ? [node.path] : [],
			memoryIds: [],
			solidified: true,
		};
	});
}

export function vaultData(
	overview: VaultOverviewView,
	graph: VaultGraphView | null,
	recent: VaultRecentView | null,
): KbData {
	const graphIds = new Set(graph?.nodes.map((node) => node.path));
	const docs = uniqueNotes(overview, recent).map((note) => docFromNote(note, graphIds.has(note.path)));
	const nodes = graph ? nodesFromGraph(graph, new Set(docs.map((doc) => doc.id))) : [];
	const edges: WikiEdge[] = (graph?.edges ?? []).map((edge) => ({
		id: `${edge.source}->${edge.target}`,
		from: edge.source,
		to: edge.target,
		rel: "",
		kind: "evidence",
	}));
	return { docs, nodes, edges, memories: [] };
}

/** 一次 readNote 的片段成阅读器的一节；缺失笔记返回空。 */
export function noteSections(read: VaultNoteReadView): ReaderSection[] {
	if (read.missing) return [];
	const range = `L${read.startLine}–${read.endLine} / ${read.totalLines}`;
	return [{ page: read.truncated ? `${range} …` : range, heading: read.title, text: read.text }];
}
