/**
 * 知识与记忆三层工作台（负责人原型 KnowledgeWikiMemoryView）的数据契约：
 * 知识库（原料仓 + 原知识阅读器）↔ Wiki 概念网络（弹簧物理图谱）↔ 记忆（结晶规则与结论）。
 * 静态原型阶段只有示例数据；接线时由宿主按这些形状供数。
 */

export type CognitiveLayer = "knowledge" | "wiki" | "memory";
export type WikiSubView = "graph" | "index";
export type KbFileExt = "PDF" | "H5AD" | "CSV" | "MD";
export type KbCategory = KbFileExt | "all";
export type BuiltinWikiCategory =
	| "wiki"
	| "paper"
	| "method"
	| "software"
	| "dataset"
	| "idea"
	| "project"
	| "run"
	| "journal"
	| "inbox"
	| "other";
export type WikiCategory = string;
export type WikiFilter = "all" | WikiCategory;
export type WikiNodeTier = "hub" | "satellite";
export type WikiNodeTone = "ok" | "accent" | "warn";
export type WikiEdgeKind = "causal" | "evidence" | "qc" | "delivery";

export interface ReaderHighlight {
	id: string;
	docId: string;
	text: string;
	pageOrRange: string;
	createdAt: number;
}

export interface ReaderSection {
	page: string;
	heading: string;
	text: string;
	cited?: boolean;
}

export interface AnnDataSummary {
	dims: string;
	samples: string;
	layers: string;
	qcRule: string;
	notes: ReaderSection[];
}

export interface CsvRowItem {
	vals: string[];
	warn?: boolean;
}

/** CSV 阅读器底部的质控标注：`text` 带 [[词条]]，`quote` 是摘录为记忆时写入的原文。 */
export interface CsvNote {
	heading: string;
	text: string;
	quote: string;
}

export interface KbDocument {
	id: string;
	ext: KbFileExt;
	title: string;
	meta: string;
	wikiIds: string[];
	memoryIds: string[];
	excerpt: string;
	/** 关联的本地 PDF 路径（.pdf 文档本身或 .md 笔记引用的附件 PDF）。 */
	pdfPath?: string;
	readerSections?: ReaderSection[];
	anndata?: AnnDataSummary;
	csvColumns?: string[];
	csvRows?: CsvRowItem[];
	csvNote?: CsvNote;
}

export interface WikiNode {
	id: string;
	slug: string;
	kind: string;
	category?: WikiCategory;
	tags?: string[];
	tier: WikiNodeTier;
	tone: WikiNodeTone;
	x: number;
	y: number;
	summary: string;
	relatedIds: string[];
	docIds: string[];
	memoryIds: string[];
	solidified: boolean;
}

export interface WikiEdge {
	id: string;
	from: string;
	to: string;
	rel: string;
	kind: WikiEdgeKind;
	curve?: number;
}

export interface LinkedMemory {
	id: string;
	category: string;
	content: string;
	wikiId: string;
	docId: string;
	recalled: number;
}

/** 三层数据（一个 state 持有，变更走 `kn-mutations.ts` 纯函数）。 */
export interface KbData {
	docs: KbDocument[];
	nodes: WikiNode[];
	edges: WikiEdge[];
	memories: LinkedMemory[];
}

export interface Point {
	x: number;
	y: number;
}

/** 单个节点的弹簧状态：当前位置、目标位置、速度、漂浮相位与拖动起点。 */
export interface NodePhysicsState extends Point {
	tx: number;
	ty: number;
	vx: number;
	vy: number;
	phase: number;
	origDragX: number;
	origDragY: number;
}

export interface GraphCamera {
	x: number;
	y: number;
	scale: number;
}

export interface BezierGeom {
	d: string;
	sx: number;
	sy: number;
	cx: number;
	cy: number;
	ex: number;
	ey: number;
	mx: number;
	my: number;
}

export interface DragState {
	type: "node" | "pan";
	nodeId?: string;
	startClientX: number;
	startClientY: number;
	origX: number;
	origY: number;
	moved: boolean;
}
