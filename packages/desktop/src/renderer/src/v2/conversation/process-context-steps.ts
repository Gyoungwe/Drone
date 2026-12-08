import type {
	ChatRow,
	ContextRecallEngine,
	ContextRecallGate,
	ContextRecallKnowledgeItem,
	ContextRecallRerank,
	RouteHint,
} from "@drone/shared";

export type ContextStepMeta =
	| { type: "jev"; route: RouteHint }
	| {
			type: "memoryRecall";
			durableCount: number;
			observationCount: number;
			memoryTitles: string[];
	  }
	| {
			type: "knowledgeRecall";
			knowledgeCount: number;
			knowledgeItems: ContextRecallKnowledgeItem[];
			engine?: ContextRecallEngine;
			recallGate?: ContextRecallGate;
			recallRerank?: ContextRecallRerank;
	  };

const DOMAIN_LABELS_ZH: Readonly<Record<string, string>> = {
	"single-cell-omics": "单细胞与转录组",
	genomics: "基因组与序列进化",
	"chem-protein-drug": "蛋白、化学与药物",
	"stats-ml": "统计与机器学习",
	"imaging-medical": "影像与医学",
	"physics-geo-materials": "物理、地理与材料",
	"data-compute": "数据与算力管线",
	"figures-presentation": "绘图与展示",
	"literature-web": "文献与联网检索",
	"bio-databases": "生物数据库",
	"writing-review": "写作与审稿",
	"research-planning": "研究规划",
	"lab-engineering": "实验平台与工程",
	"knowledge-base": "知识库",
	"external-apps": "外部应用与 MCP",
	other: "其他",
};

const DOMAIN_LABELS_EN: Readonly<Record<string, string>> = {
	"single-cell-omics": "Single-cell & Transcriptomics",
	genomics: "Genomics & Phylogenetics",
	"chem-protein-drug": "Protein, Chemistry & Drug",
	"stats-ml": "Statistics & ML",
	"imaging-medical": "Imaging & Medical",
	"physics-geo-materials": "Physics, Geo & Materials",
	"data-compute": "Data & Compute",
	"figures-presentation": "Figures & Slides",
	"literature-web": "Literature & Web",
	"bio-databases": "Bio Databases",
	"writing-review": "Writing & Review",
	"research-planning": "Research Planning",
	"lab-engineering": "Lab & Engineering",
	"knowledge-base": "Knowledge Base",
	"external-apps": "External Apps & MCP",
	other: "Other",
};

/** 将领域 ID 映射为当前语言的展示名；未知领域保留原 ID。 */
export function domainLabel(id: string, lang: string): string {
	const map = lang === "en" ? DOMAIN_LABELS_EN : DOMAIN_LABELS_ZH;
	return map[id] ?? id;
}

function parseJsonArgs(raw: string): Record<string, unknown> | null {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("{")) return null;
	try {
		const parsed = JSON.parse(trimmed);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function firstString(obj: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
	if (!obj) return undefined;
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function truncate(text: string, max = 64): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** 记忆类工具的细分动词：按 memory_save 的 action 或工具名区分检索 / 读取 / 写入 / 清理。 */
export function memoryToolVerb(
	name: string,
	args: string,
): "memory" | "memoryRead" | "memorySave" | "memoryForget" {
	const n = name.toLowerCase();
	const parsed = parseJsonArgs(args);
	const action = typeof parsed?.action === "string" ? parsed.action.toLowerCase() : "";
	if (action === "read" || action === "list" || action === "get") return "memoryRead";
	if (action === "forget" || action === "delete" || action === "remove") return "memoryForget";
	if (action === "save" || action === "write" || action === "update") return "memorySave";
	if (n.includes("forget") || n.includes("delete")) return "memoryForget";
	if (n.includes("save") || n.includes("write")) return "memorySave";
	if (n.includes("read") || n.includes("list")) return "memoryRead";
	return "memory";
}

/** 知识库类工具的细分动词：区分导航检索 / 精读笔记 / 更新条目。 */
export function knowledgeToolVerb(
	name: string,
	args: string,
): "knowledge" | "knowledgeSearch" | "knowledgeRead" | "knowledgeWrite" {
	const n = name.toLowerCase();
	if (n === "research_prepare_knowledge" || /search|nav|list|find|query|index/.test(n)) {
		return "knowledgeSearch";
	}
	if (/read|get|open|view|fetch|inspect/.test(n)) return "knowledgeRead";
	if (/write|update|edit|save|create|append|put|patch|delete/.test(n)) return "knowledgeWrite";
	const parsed = parseJsonArgs(args);
	const action = typeof parsed?.action === "string" ? parsed.action.toLowerCase() : "";
	if (/search|list|nav|find|query/.test(action)) return "knowledgeSearch";
	if (/read|get|open/.test(action)) return "knowledgeRead";
	if (/write|update|edit|save|create|delete/.test(action)) return "knowledgeWrite";
	return "knowledge";
}

/** 为记忆与知识库主动调用工具提取更清晰的作用对象（查询词 / 记忆名 / [[笔记路径]]）。 */
export function contextToolTarget(kind: "memory" | "knowledge", args: string): string | undefined {
	const parsed = parseJsonArgs(args);
	if (!parsed) return undefined;
	if (kind === "memory") {
		const hit = firstString(parsed, ["query", "name", "title", "topic", "file", "id"]);
		return hit ? truncate(hit) : undefined;
	}
	const notePath = firstString(parsed, ["path", "note", "notePath", "file"]);
	if (notePath) {
		const formatted = notePath.includes("[[") ? notePath : `[[${notePath}]]`;
		return truncate(formatted);
	}
	const query = firstString(parsed, ["query", "topic", "question", "title", "keyword"]);
	return query ? truncate(query) : undefined;
}

export interface ContextStepSeed {
	id: string;
	kind: "jev" | "memory" | "knowledge";
	verb: "jev" | "memoryRecall" | "knowledgeRecall";
	tool: string;
	target: string;
	status: "done";
	detail: string;
	output: string;
	contextMeta: ContextStepMeta;
}

/** 从过程段行序列中提取 Jev 路由步骤（固定排在 ProcessBlock 最前面）。 */
export function jevStepsFromRows(rows: readonly ChatRow[]): ContextStepSeed[] {
	const steps: ContextStepSeed[] = [];
	for (const row of rows) {
		if (row.kind !== "message" || row.message.kind !== "assistant") continue;
		const route = row.message.route;
		if (route?.source !== "jev") continue;
		const pct = route.confidence > 0 ? `${Math.round(route.confidence * 100)}%` : "";
		steps.push({
			id: `${row.key}:jev`,
			kind: "jev",
			verb: "jev",
			tool: "jev",
			target: pct,
			status: "done",
			detail: route.text.trim(),
			output: "",
			contextMeta: { type: "jev", route },
		});
	}
	return steps;
}

/** 从过程段行序列中提取首轮自动上下文召回步骤（记忆 + 关联知识库笔记，零命中不生成）。 */
export function recallStepsFromRows(rows: readonly ChatRow[]): ContextStepSeed[] {
	const steps: ContextStepSeed[] = [];
	for (const row of rows) {
		if (row.kind !== "message" || row.message.kind !== "assistant") continue;
		const recall = row.message.contextRecall;
		if (!recall) continue;
		const memoryTotal = recall.durableCount + recall.observationCount;
		if (memoryTotal > 0) {
			const firstTitle = recall.memoryTitles[0] ?? "";
			const target = firstTitle
				? truncate(recall.memoryTitles.length > 1 ? `${firstTitle}…` : firstTitle)
				: "";
			steps.push({
				id: `${row.key}:recall-memory`,
				kind: "memory",
				verb: "memoryRecall",
				tool: "memory",
				target,
				status: "done",
				detail: recall.memoryTitles.map((title) => `• ${title}`).join("\n"),
				output: "",
				contextMeta: {
					type: "memoryRecall",
					durableCount: recall.durableCount,
					observationCount: recall.observationCount,
					memoryTitles: recall.memoryTitles,
				},
			});
		}
		if (recall.knowledgeCount > 0 || recall.recallGate || recall.recallRerank) {
			const first = recall.knowledgeItems[0];
			const firstTitle = recall.recallRerank?.titles?.[0];
			const target = first
				? truncate(recall.knowledgeItems.length > 1 ? `[[${first.path}]] …` : `[[${first.path}]]`)
				: firstTitle
					? truncate((recall.recallRerank?.titles?.length ?? 0) > 1 ? `${firstTitle}…` : firstTitle)
					: "";
			steps.push({
				id: `${row.key}:recall-knowledge`,
				kind: "knowledge",
				verb: "knowledgeRecall",
				tool: "knowledge",
				target,
				status: "done",
				detail: recall.knowledgeItems
					.map((item) =>
						item.title && item.title !== item.path ? `[[${item.path}]] ${item.title}` : `[[${item.path}]]`,
					)
					.join("\n"),
				output: "",
				contextMeta: {
					type: "knowledgeRecall",
					knowledgeCount: recall.knowledgeCount,
					knowledgeItems: recall.knowledgeItems,
					...(recall.engine ? { engine: recall.engine } : {}),
					...(recall.recallGate ? { recallGate: recall.recallGate } : {}),
					...(recall.recallRerank ? { recallRerank: recall.recallRerank } : {}),
				},
			});
		}
	}
	return steps;
}
