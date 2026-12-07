import type { VaultSearchHitView } from "@drone/shared";
import type { KbCategory, KbData, KbDocument, LinkedMemory, WikiEdge, WikiFilter, WikiNode } from "./types";
import { classifyWikiNode, docFromNote } from "./vault-data";

/** 三层数据的纯变更：写入记忆（同步资料 / 词条的反向索引）、建链、加词条、删路径，以及筛选。 */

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

/** 从本地三层数据中移除已移入回收站的文档 / Wiki 节点及其关联边。 */
export function withoutPath(data: KbData, targetPath: string): KbData {
	const docs = data.docs
		.filter((d) => d.id !== targetPath)
		.map((d) => ({ ...d, wikiIds: d.wikiIds.filter((id) => id !== targetPath) }));
	const nodes = data.nodes
		.filter((n) => n.id !== targetPath)
		.map((n) => ({
			...n,
			relatedIds: n.relatedIds.filter((id) => id !== targetPath),
			docIds: n.docIds.filter((id) => id !== targetPath),
		}));
	const edges = data.edges.filter((e) => e.from !== targetPath && e.to !== targetPath);
	return { ...data, docs, nodes, edges };
}

const has = (text: string, q: string) => text.toLowerCase().includes(q);

export function filterDocs(docs: readonly KbDocument[], cat: KbCategory, q: string): KbDocument[] {
	return docs.filter(
		(d) => (cat === "all" || d.ext === cat) && (!q || has(d.title, q) || has(d.meta, q) || has(d.ext, q)),
	);
}

/** 融合后端 FTS 检索命中（含不在最近 40 条内的旧笔记）与本地匹配，保留正文摘要 `hit.text`。 */
export function mergeSearchDocs(
	docs: readonly KbDocument[],
	hits: readonly VaultSearchHitView[] | null,
	cat: KbCategory,
	q: string,
): KbDocument[] {
	if (hits === null) return filterDocs(docs, cat, q);
	const byPath = new Map(docs.map((d) => [d.id, d]));
	const merged: KbDocument[] = [];
	const seen = new Set<string>();
	for (const hit of hits) {
		if (!hit.path || seen.has(hit.path)) continue;
		seen.add(hit.path);
		const existing = byPath.get(hit.path);
		const excerpt = hit.text.trim();
		const base = existing ?? docFromNote({ path: hit.path, title: hit.title, kind: hit.kind }, false);
		merged.push(excerpt ? { ...base, excerpt } : base);
	}
	for (const doc of filterDocs(docs, "all", q)) {
		if (!seen.has(doc.id)) {
			seen.add(doc.id);
			merged.push(doc);
		}
	}
	return cat === "all" ? merged : merged.filter((d) => d.ext === cat);
}

/** 按分类 + 标签 + 搜索词过滤 Wiki 节点；若 Vault 中暂无 wiki 节点，默认 wiki 视图平滑回退为全部节点以免空图。 */
export function filterNodes(
	nodes: readonly WikiNode[],
	q: string,
	cat: WikiFilter = "all",
	tag = "",
	ftsHitPaths?: ReadonlySet<string> | null,
): WikiNode[] {
	const hasWiki = nodes.some((n) => (n.category ?? classifyWikiNode(n)) === "wiki");
	const effectiveCat = cat === "wiki" && !hasWiki ? "all" : cat;
	return nodes.filter((w) => {
		const wCat = w.category ?? classifyWikiNode(w);
		if (effectiveCat === "wiki") {
			if (wCat !== "wiki" && w.tier !== "hub") return false;
		} else if (effectiveCat !== "all" && wCat !== effectiveCat) {
			return false;
		}
		if (tag && !(w.tags ?? [w.kind]).includes(tag)) return false;
		if (!q) return true;
		if (ftsHitPaths?.has(w.id)) return true;
		return has(w.slug, q) || has(w.summary, q) || has(w.kind, q) || has(w.id, q);
	});
}

/** 节点数较大时聚焦核心 Hub 与选中节点的 1-hop 邻域。 */
export function focusGraphNodes(
	nodes: readonly WikiNode[],
	edges: readonly WikiEdge[],
	selectedId: string,
	expandAll: boolean,
	threshold = 24,
): WikiNode[] {
	if (expandAll || nodes.length <= threshold) return [...nodes];
	const visible = new Set<string>();
	for (const n of nodes) {
		if (n.tier === "hub" || n.id === selectedId) visible.add(n.id);
	}
	const anchor = selectedId || nodes[0]?.id || "";
	if (anchor) {
		visible.add(anchor);
		for (const e of edges) {
			if (e.from === anchor) visible.add(e.to);
			if (e.to === anchor) visible.add(e.from);
		}
	}
	return nodes.filter((n) => visible.has(n.id));
}

/** `[[词条]]` 标记换回纯文本（摘录为记忆时用）。 */
export function stripWikiMarks(text: string): string {
	return text.replaceAll(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target: string, label?: string) =>
		(label ?? target).trim(),
	);
}
