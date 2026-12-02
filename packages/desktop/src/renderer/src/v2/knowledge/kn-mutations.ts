import { SAMPLE_DOCS } from "./sample-docs";
import { SAMPLE_EDGES, SAMPLE_MEMORIES, SAMPLE_NODES } from "./sample-graph";
import type { KbCategory, KbData, KbDocument, LinkedMemory, WikiEdge, WikiNode } from "./types";

/** 三层数据的纯变更：写入记忆（同步资料 / 词条的反向索引）、建链、加词条、导入资料，以及筛选。 */

export const SAMPLE_DATA: KbData = {
	docs: SAMPLE_DOCS,
	nodes: SAMPLE_NODES,
	edges: SAMPLE_EDGES,
	memories: SAMPLE_MEMORIES,
};

/** 新记忆置顶；`solidify` 时把词条标为已固化并挂上记忆，否则挂到来源资料上。 */
export function withMemory(data: KbData, mem: LinkedMemory, solidify = false): KbData {
	const memories = [mem, ...data.memories];
	if (solidify) {
		const nodes = data.nodes.map((n) =>
			n.id === mem.wikiId ? { ...n, solidified: true, memoryIds: [...n.memoryIds, mem.id] } : n,
		);
		return { ...data, memories, nodes };
	}
	const docs = data.docs.map((d) => (d.id === mem.docId ? { ...d, memoryIds: [...d.memoryIds, mem.id] } : d));
	return { ...data, memories, docs };
}

function addRelated(node: WikiNode, other: string): WikiNode {
	return node.relatedIds.includes(other) ? node : { ...node, relatedIds: [...node.relatedIds, other] };
}

/** 加一条边并在两端节点互记双向链接。 */
export function withLink(data: KbData, edge: WikiEdge): KbData {
	const nodes = data.nodes.map((n) => {
		if (n.id === edge.from) return addRelated(n, edge.to);
		if (n.id === edge.to) return addRelated(n, edge.from);
		return n;
	});
	return { ...data, nodes, edges: [...data.edges, edge] };
}

/** 新词条挂在锚点之后，锚点记一条双向链接。 */
export function withNode(data: KbData, node: WikiNode, edge: WikiEdge): KbData {
	const nodes = [...data.nodes.map((n) => (n.id === edge.from ? addRelated(n, node.id) : n)), node];
	return { ...data, nodes, edges: [...data.edges, edge] };
}

export function withDoc(data: KbData, doc: KbDocument): KbData {
	return { ...data, docs: [doc, ...data.docs] };
}

const has = (text: string, q: string) => text.toLowerCase().includes(q);

export function filterDocs(docs: readonly KbDocument[], cat: KbCategory, q: string): KbDocument[] {
	return docs.filter(
		(d) => (cat === "all" || d.ext === cat) && (!q || has(d.title, q) || has(d.meta, q) || has(d.ext, q)),
	);
}

export function filterNodes(nodes: readonly WikiNode[], q: string): WikiNode[] {
	return nodes.filter((w) => !q || has(w.slug, q) || has(w.summary, q) || has(w.kind, q));
}

export function filterMemories(memories: readonly LinkedMemory[], q: string): LinkedMemory[] {
	return memories.filter((m) => !q || has(m.content, q) || has(m.category, q));
}

/** `[[词条]]` 标记换回纯文本（摘录为记忆时用）。 */
export function stripWikiMarks(text: string): string {
	return text.replace(/\[\[([^\]]+)\]\]/g, "$1");
}
