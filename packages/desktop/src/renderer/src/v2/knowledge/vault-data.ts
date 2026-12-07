import type {
	VaultGraphView,
	VaultNoteReadView,
	VaultNoteView,
	VaultOverviewView,
	VaultRecentView,
} from "@drone/shared";
import { isPaperOrLiteratureNote } from "../reader/vault-reader-client";
import type { KbData, KbDocument, KbFileExt, ReaderSection, WikiCategory, WikiEdge, WikiNode } from "./types";

/**
 * pi-knowledge 读话题的视图模型 → 工作台三层数据（纯函数）。知识库 = 最近笔记（按类目合并去重），
 * Wiki = 笔记链接图（节点即笔记，路径作 id），记忆由宿主记忆接口另供。
 */

export const EMPTY_DATA: KbData = { docs: [], nodes: [], edges: [], memories: [] };

const CENTER = { x: 385, y: 230 };

/** 按路径后缀识别资料类型，不再写死 MD。 */
export function detectFileExt(filePath: string): KbFileExt {
	const lower = filePath.trim().toLowerCase();
	if (lower.endsWith(".pdf")) return "PDF";
	if (lower.endsWith(".h5ad")) return "H5AD";
	if (lower.endsWith(".csv") || lower.endsWith(".tsv")) return "CSV";
	return "MD";
}

function resolveRelativePdf(rawLink: string, notePath: string): string {
	const cleaned = rawLink
		.trim()
		.replaceAll(/^["'<]|["'>]$/g, "")
		.replace(/#.*$/, "")
		.split("|")[0]
		?.trim();
	if (!cleaned) return "";
	if (cleaned.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(cleaned)) return cleaned;
	if (cleaned.includes("/")) return cleaned.replace(/^\.\//, "");
	const dirIdx = notePath.lastIndexOf("/");
	return dirIdx > 0 ? `${notePath.slice(0, dirIdx + 1)}${cleaned}` : cleaned;
}

/** 从笔记 frontmatter 或正文链接中提取关联的本地 PDF 路径。 */
export function extractLinkedPdf(text: string, notePath: string): string | undefined {
	if (notePath.toLowerCase().endsWith(".pdf")) return notePath;
	const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	if (fmMatch?.[1]) {
		const fmPdf = /^(?:pdf|attachment|pdf_path|file)\s*:\s*(.+?\.pdf)\s*$/im.exec(fmMatch[1]);
		if (fmPdf?.[1]) {
			const resolved = resolveRelativePdf(fmPdf[1], notePath);
			if (resolved) return resolved;
		}
	}
	const wikiPdf = /!?\[\[([^\]|\n]+\.pdf)(?:\|[^\]]*)?\]\]/i.exec(text);
	if (wikiPdf?.[1]) {
		const resolved = resolveRelativePdf(wikiPdf[1], notePath);
		if (resolved) return resolved;
	}
	const mdPdf = /\[[^\]]*\]\(([^)\n]+\.pdf(?:#[^)\n]*)?)\)/i.exec(text);
	if (mdPdf?.[1] && !/^https?:\/\//i.test(mdPdf[1].trim())) {
		const resolved = resolveRelativePdf(mdPdf[1], notePath);
		if (resolved) return resolved;
	}
	return undefined;
}

/** 按 kind 与路径前缀对 Wiki 节点分类：概念页 / 文献 / 软件 / 项目 / 其他笔记。 */
export function classifyWikiNode(node: { kind: string; path?: string; id?: string }): WikiCategory {
	const kind = node.kind.trim().toLowerCase();
	const path = (node.path ?? node.id ?? "").trim();
	if (kind === "wiki" || kind === "concept" || /^wiki\//i.test(path)) return "concept";
	if (isPaperOrLiteratureNote(kind, path)) return "paper";
	if (kind === "software" || /(?:^|\/)software\//i.test(path)) return "software";
	if (kind === "project" || /(?:^|\/)projects\//i.test(path)) return "project";
	return "note";
}

function deriveTags(path: string, kind: string): string[] {
	const tags = new Set<string>();
	const cleanKind = kind.trim();
	if (cleanKind) tags.add(cleanKind);
	const segments = path.split("/").filter(Boolean);
	if (segments.length > 1 && segments[0]) tags.add(segments[0]);
	return [...tags];
}

export function docFromNote(note: VaultNoteView, inGraph: boolean): KbDocument {
	const ext = detectFileExt(note.path);
	return {
		id: note.path,
		ext,
		title: note.title || note.path,
		meta: `${note.kind} · ${note.path}`,
		wikiIds: inGraph ? [note.path] : [],
		memoryIds: [],
		excerpt: "",
		...(ext === "PDF" ? { pdfPath: note.path } : {}),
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
	const sorted = graph.nodes.toSorted((a, b) => b.degree - a.degree);
	const hubCut = sorted[Math.min(2, sorted.length - 1)]?.degree ?? 0;
	return sorted.map((node, index) => {
		const hub = node.degree > 0 && node.degree >= hubCut;
		const angle = (index / Math.max(sorted.length, 1)) * Math.PI * 2;
		const radius = hub ? 90 : 170;
		const category = classifyWikiNode(node);
		return {
			id: node.path,
			slug: node.title || node.path,
			kind: node.kind,
			category,
			tags: deriveTags(node.path, node.kind),
			tier: hub ? "hub" : "satellite",
			tone: category === "concept" ? "accent" : "ok",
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
