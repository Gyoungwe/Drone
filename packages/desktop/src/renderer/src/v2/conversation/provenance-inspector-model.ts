import type { UIMessage } from "../../stores/transcript";

export interface ProvenanceClaim {
	readonly id: string;
	readonly text: string;
	readonly metric?: string;
	readonly location?: string;
}

export interface ProvenanceCapsule {
	readonly runId: string;
	readonly manifestSha256?: string;
	readonly scriptPath?: string;
	readonly tablePath?: string;
	readonly rowRef?: string;
}

export interface ProvenanceHypothesis {
	readonly hypothesisId: string;
	readonly title?: string;
	readonly planSha256?: string;
	readonly ledgerStatus: "supported" | "negative" | "refuted" | "pending";
	readonly planPath?: string;
}

export interface ProvenanceLiterature {
	readonly doi?: string;
	readonly pmid?: string;
	readonly title?: string;
	readonly section?: string;
	readonly excerpt?: string;
	readonly pdfPath?: string;
	readonly page?: number;
}

/** 四位一体双向证据溯源链：断言 ↔ 分析胶囊 ↔ 课题假设 ↔ 源文献 */
export interface ProvenanceChain {
	readonly id: string;
	readonly claim: ProvenanceClaim;
	readonly capsule?: ProvenanceCapsule;
	readonly hypothesis?: ProvenanceHypothesis;
	readonly literature?: ProvenanceLiterature;
}

export const PROVENANCE_GRAPH_REL_PATH = ".pi/drone/inquiry/provenance-graph.jsonl";
const PROVENANCE_TOOLS = new Set(["provenance_graph_query", "provenance_graph_record"]);

const asRec = (v: unknown): Record<string, unknown> | null =>
	v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const readStr = (rec: Record<string, unknown> | null, keys: readonly string[]): string | undefined => {
	if (!rec) return undefined;
	for (const k of keys) {
		const v = rec[k];
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return undefined;
};

const readNum = (rec: Record<string, unknown> | null, keys: readonly string[]): number | undefined => {
	if (!rec) return undefined;
	for (const k of keys) {
		const v = rec[k];
		if (typeof v === "number" && Number.isFinite(v)) return v;
		if (typeof v === "string" && /^\d+$/u.test(v.trim())) return Number(v.trim());
	}
	return undefined;
};

function normalizeLedgerStatus(raw: string | undefined): ProvenanceHypothesis["ledgerStatus"] {
	const value = (raw ?? "").toLowerCase();
	if (value === "supported" || value === "positive" || value === "verified") return "supported";
	if (value === "refuted" || value === "falsified") return "refuted";
	if (value === "negative" || value === "null") return "negative";
	return "pending";
}

function parseCapsule(rec: Record<string, unknown>): ProvenanceCapsule | undefined {
	const cap = asRec(rec.capsule) ?? asRec(rec.analysis) ?? rec;
	const runId = readStr(cap, ["runId", "run_id", "capsuleId"]);
	const scriptPath = readStr(cap, ["scriptPath", "script_path", "script"]);
	const tablePath = readStr(cap, ["tablePath", "table_path", "csvPath", "resultPath"]);
	if (!runId && !scriptPath && !tablePath) return undefined;
	const rowNum = readNum(cap, ["row", "rowIndex", "line"]);
	const rowRef = readStr(cap, ["rowRef", "row_ref"]) ?? (rowNum !== undefined ? String(rowNum) : undefined);
	return {
		runId: runId ?? "run",
		manifestSha256: readStr(cap, ["manifestSha256", "manifest_sha256", "sha256"]),
		scriptPath,
		tablePath,
		rowRef,
	};
}

function parseHypothesis(rec: Record<string, unknown>): ProvenanceHypothesis | undefined {
	const hyp = asRec(rec.hypothesis) ?? asRec(rec.inquiry) ?? rec;
	const hypothesisId = readStr(hyp, ["hypothesisId", "hypothesis_id", "inquiryId", "inquiry_id"]);
	const planSha256 = readStr(hyp, ["planSha256", "plan_sha256"]);
	if (!hypothesisId && !planSha256) return undefined;
	return {
		hypothesisId: hypothesisId ?? "H-001",
		title: readStr(hyp, ["hypothesisTitle", "title"]),
		planSha256,
		ledgerStatus: normalizeLedgerStatus(readStr(hyp, ["ledgerStatus", "ledger_status", "status"])),
		planPath: readStr(hyp, ["planPath", "plan_path"]),
	};
}

function parseLiterature(rec: Record<string, unknown>): ProvenanceLiterature | undefined {
	const lit = asRec(rec.literature) ?? asRec(rec.source) ?? rec;
	const doi = readStr(lit, ["doi", "DOI"]);
	const pmid = readStr(lit, ["pmid", "PMID"]);
	const excerpt = readStr(lit, ["excerpt", "quote", "passage"]);
	const pdfPath = readStr(lit, ["pdfPath", "pdf_path", "path"]);
	if (!doi && !pmid && !excerpt && !pdfPath) return undefined;
	return {
		doi,
		pmid,
		title: readStr(lit, ["paperTitle", "title"]),
		section: readStr(lit, ["section", "heading"]),
		excerpt,
		pdfPath,
		page: readNum(lit, ["page", "pageNumber"]),
	};
}

/** 将单条记录归一化为四位一体溯源链。 */
export function parseProvenanceRecord(raw: unknown, fallbackIndex = 0): ProvenanceChain | null {
	const rec = asRec(raw);
	if (!rec) return null;
	const claimObj = asRec(rec.claim);
	const text =
		readStr(claimObj, ["text", "statement", "summary"]) ??
		readStr(rec, ["claimText", "claim_text", "statement", "claim", "summary"]);
	const metric = readStr(claimObj, ["metric", "statistic"]) ?? readStr(rec, ["metric", "statistic"]);
	const location =
		readStr(claimObj, ["location", "figureRef", "figure_ref"]) ?? readStr(rec, ["location", "figureRef"]);
	const capsule = parseCapsule(rec);
	const hypothesis = parseHypothesis(rec);
	const literature = parseLiterature(rec);
	if (!text && !metric && !capsule && !hypothesis && !literature) return null;
	const claimId =
		readStr(claimObj, ["id"]) ?? readStr(rec, ["claimId", "id"]) ?? `claim-${fallbackIndex + 1}`;
	return {
		id: readStr(rec, ["id", "chainId"]) ?? claimId,
		claim: {
			id: claimId,
			text: text ?? metric ?? capsule?.runId ?? hypothesis?.hypothesisId ?? claimId,
			metric,
			location,
		},
		capsule,
		hypothesis,
		literature,
	};
}

function collectFromPayload(payload: unknown): ProvenanceChain[] {
	if (Array.isArray(payload)) {
		return payload
			.map((item, idx) => parseProvenanceRecord(item, idx))
			.filter((x): x is ProvenanceChain => x !== null);
	}
	const rec = asRec(payload);
	if (!rec) return [];
	for (const key of ["chains", "records", "items", "edges", "results"] as const) {
		if (Array.isArray(rec[key])) return collectFromPayload(rec[key]);
	}
	const single = parseProvenanceRecord(rec, 0);
	return single ? [single] : [];
}

/** 解析工作区 `.pi/drone/inquiry/provenance-graph.jsonl` 文件文本。 */
export function parseProvenanceJsonl(text: string): ProvenanceChain[] {
	const chains: ProvenanceChain[] = [];
	for (const rawLine of text.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (!line) continue;
		try {
			chains.push(...collectFromPayload(JSON.parse(line) as unknown));
		} catch {
			// 忽略损坏单行
		}
	}
	return mergeProvenanceChains(chains, []);
}

/** 从当前会话消息的 `provenance_graph_query` / `provenance_graph_record` 工具结果提取溯源链。 */
export function extractProvenanceFromMessages(messages: readonly UIMessage[]): ProvenanceChain[] {
	const chains: ProvenanceChain[] = [];
	for (const msg of messages) {
		if (msg.kind !== "assistant") continue;
		for (const tool of msg.tools) {
			if (!PROVENANCE_TOOLS.has(tool.name) || tool.state === "error") continue;
			const fromDetails = collectFromPayload(tool.details);
			if (fromDetails.length > 0) {
				chains.push(...fromDetails);
				continue;
			}
			const trimmed = tool.output.trim();
			if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
				try {
					chains.push(...collectFromPayload(JSON.parse(trimmed) as unknown));
				} catch {
					// 纯文本输出跳过
				}
			}
		}
	}
	return mergeProvenanceChains(chains, []);
}

/** 合并工具结果与工作区 jsonl 溯源链，按 id 去重（优先保留较新的工具态）。 */
export function mergeProvenanceChains(
	primary: readonly ProvenanceChain[],
	secondary: readonly ProvenanceChain[],
): ProvenanceChain[] {
	const map = new Map<string, ProvenanceChain>();
	for (const item of secondary) map.set(item.id, item);
	for (const item of primary) map.set(item.id, item);
	return [...map.values()];
}

export const formatShortHash = (hash: string | undefined): string =>
	!hash ? "" : hash.length > 10 ? hash.slice(0, 10) : hash;

const VALID_DOI_RE = /^10\.\d{4,9}\/[^\s#?<>"]+$/u;

export function isSafeExternalHttpUrl(raw: string): boolean {
	try {
		const parsed = new URL(raw);
		return parsed.protocol === "https:" || parsed.protocol === "http:";
	} catch {
		return false;
	}
}

export function resolveLiteratureUrl(lit: ProvenanceLiterature): string | null {
	if (lit.doi) {
		const stripped = lit.doi
			.trim()
			.replace(/^https?:\/\/(?:dx\.)?doi\.org\//iu, "")
			.replace(/^doi:\s*/iu, "");
		if (VALID_DOI_RE.test(stripped)) {
			const candidate = `https://doi.org/${encodeURI(stripped)}`;
			if (isSafeExternalHttpUrl(candidate)) return candidate;
		}
	}
	if (lit.pmid) {
		const trimmed = lit.pmid.trim().replace(/^pmid:\s*/iu, "");
		if (/^\d+$/u.test(trimmed)) return `https://pubmed.ncbi.nlm.nih.gov/${trimmed}/`;
	}
	return null;
}

export function matchesProvenanceQuery(chain: ProvenanceChain, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	const fields = [
		chain.claim.text,
		chain.claim.metric,
		chain.claim.location,
		chain.capsule?.runId,
		chain.capsule?.scriptPath,
		chain.capsule?.tablePath,
		chain.hypothesis?.hypothesisId,
		chain.hypothesis?.planSha256,
		chain.literature?.doi,
		chain.literature?.pmid,
		chain.literature?.title,
		chain.literature?.excerpt,
	];
	return fields.filter(Boolean).join(" ").toLowerCase().includes(needle);
}
