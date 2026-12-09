import type { StepStatus } from "./process-model";

export type AcpPlanStatus = "pending" | "in_progress" | "completed" | "failed";
export interface AcpPlanEntry {
	status: AcpPlanStatus;
	content: string;
}
export type AcpThinkingSegment =
	| { kind: "thought"; text: string; summary: string }
	| { kind: "acpTool"; name: string; title: string; status: StepStatus; detail: string }
	| { kind: "acpPlan"; entries: AcpPlanEntry[]; summary: string };

const TOOL_LINE_RE = /^\[Antigravity tool:\s*(.+?)(?:\s+[—–-]\s+([a-zA-Z_ -]+))?\]$/u;
const TOOL_UPDATE_LINE_RE = /^\[Antigravity tool update:\s*(.+?)(?:\s+[—–-]\s+([a-zA-Z_ -]+))?\]$/u;
const PLAN_HEAD_RE = /^\[Antigravity plan\]$/iu;
const PLAN_ENTRY_RE = /^-\s*\[([^\]]+)\]\s*(.+)$/u;
const ACP_MARKER_RE = /^\[Antigravity\s+(?:tool|tool update|plan)\b/iu;
const OUTER_FENCE_RE = /^```([a-zA-Z0-9_-]*)[ \t]*\r?\n([\s\S]*?)\r?\n```$/u;
const REQUEST_ID_ONLY_RE = /^\s*\{\s*"requestId"\s*:\s*"[^"]+"\s*\}\s*$/u;
const PROSE_FENCE_LANGS = new Set(["", "text", "txt", "markdown", "md", "plain", "plaintext"]);
const PYTHON_FENCE_LANGS = new Set(["python", "py"]);
const PYTHON_CODE_LINE_RE =
	/^(?:import\s+\w|from\s+[\w.]+\s+import\b|def\s+\w+\s*\(|async\s+def\s+\w+\s*\(|class\s+\w+|return\b|raise\b|try:|except\b|finally:|with\s+|for\s+\w+\s+in\b|while\s+|if\s+.+:|elif\s+.+:|else:|@\w+|[A-Za-z_]\w*\s*(?:\[[^\]]+\])?\s*[+\-*/]?=\s*\S|[A-Za-z_][\w.]*\([^)]*\)\s*$)/u;
const PYTHON_STRUCT_LINE_RE =
	/^(?:[{}[\](),]+:?|["'][^"'\n]+["']\s*:\s*.+,?|[A-Za-z_]\w*\s*(?:=|,|\)\s*:?))$/u;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/u;

const truncateSummary = (raw: string): string => {
	const cleaned = raw.trim();
	return cleaned.length > 80 ? `${cleaned.slice(0, 79)}…` : cleaned;
};

function mapToolStatus(raw?: string): StepStatus {
	const norm = (raw ?? "")
		.trim()
		.toLowerCase()
		.replaceAll(/[\s-]+/g, "_");
	if (norm === "completed" || norm === "done" || norm === "success" || norm === "succeeded") return "done";
	if (
		norm === "failed" ||
		norm === "error" ||
		norm === "cancelled" ||
		norm === "canceled" ||
		norm === "rejected"
	) {
		return "error";
	}
	return "active";
}

function mapPlanStatus(raw: string): AcpPlanStatus {
	const norm = raw
		.trim()
		.toLowerCase()
		.replaceAll(/[\s-]+/g, "_");
	if (norm === "completed" || norm === "done" || norm === "finished" || norm === "x") return "completed";
	if (norm === "in_progress" || norm === "running" || norm === "active") return "in_progress";
	if (norm === "failed" || norm === "error" || norm === "cancelled" || norm === "canceled") return "failed";
	return "pending";
}

const extractToolToken = (title: string): string => (title.trim().split(/[\s(:]/u, 1)[0] ?? "").toLowerCase();

function normalizeExistingTools(names: readonly string[]): Set<string> {
	const set = new Set<string>();
	for (const name of names) {
		const lower = name.trim().toLowerCase();
		if (!lower) continue;
		set.add(lower);
		if (lower.startsWith("pi_")) set.add(lower.slice(3));
	}
	return set;
}

function isDuplicateMcpBridgeTool(title: string, existingTools: ReadonlySet<string>): boolean {
	if (existingTools.size === 0) return false;
	const token = extractToolToken(title);
	if (!token) return false;
	return (
		existingTools.has(token) ||
		(token.startsWith("pi_") && existingTools.has(token.slice(3))) ||
		(token.startsWith("mcp__pi__") && existingTools.has(token.slice(9)))
	);
}

function looksLikePureCode(inner: string, lang: string): boolean {
	if (PROSE_FENCE_LANGS.has(lang) || ACP_MARKER_RE.test(inner.trim()) || inner.includes("[Antigravity ")) {
		return false;
	}
	if (!PYTHON_FENCE_LANGS.has(lang)) return true;
	const lines = inner
		.split(/\r?\n/u)
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !l.startsWith("#"));
	if (lines.length === 0) return false;
	let strongCodeLines = 0;
	let structLines = 0;
	for (const line of lines) {
		if (CJK_RE.test(line) && !/["'`]/u.test(line)) return false;
		if (PYTHON_CODE_LINE_RE.test(line)) strongCodeLines += 1;
		else if (PYTHON_STRUCT_LINE_RE.test(line)) structLines += 1;
	}
	return strongCodeLines > 0 && (strongCodeLines + structLines) / lines.length >= 0.5;
}

/** Strip a redundant outer code fence (` ```python ` / ` ```text ` / ` ``` `) wrapping natural-language thinking. */
export function stripOuterThoughtFence(raw: string): string {
	const trimmed = raw.trim();
	const match = OUTER_FENCE_RE.exec(trimmed);
	if (!match) return trimmed;
	const lang = (match[1] ?? "").toLowerCase();
	const inner = match[2] ?? "";
	if (inner.includes("```")) return trimmed;
	return looksLikePureCode(inner, lang) ? trimmed : inner.trim();
}

/** Pick a clean first-line summary for a thought block, never exposing internal ACP protocol tags. */
export function summarizeThought(raw: string): string {
	for (const line of raw.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (
			!trimmed ||
			trimmed.startsWith("```") ||
			/^[-=_]{3,}$/u.test(trimmed) ||
			ACP_MARKER_RE.test(trimmed)
		) {
			continue;
		}
		const cleaned = trimmed
			.replace(/^#{1,6}\s+/u, "")
			.replace(/^>\s*/u, "")
			.replace(/^[-*+]\s+/u, "")
			.replaceAll(/\*\*(.+?)\*\*/gu, "$1")
			.replaceAll(/`([^`]+)`/gu, "$1")
			.trim();
		if (cleaned) return truncateSummary(cleaned);
	}
	return "";
}

/** Return true when `antigravity_acp_permission` args only contain an opaque UUID `requestId`. */
export function isRequestIdOnlyArgs(args: string): boolean {
	const trimmed = args.trim();
	if (!trimmed || REQUEST_ID_ONLY_RE.test(trimmed)) return true;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return (
			Boolean(parsed) &&
			typeof parsed === "object" &&
			!Array.isArray(parsed) &&
			Object.keys(parsed as Record<string, unknown>).length === 1 &&
			"requestId" in (parsed as Record<string, unknown>)
		);
	} catch {
		return false;
	}
}

function flushThought(buf: string[], out: AcpThinkingSegment[]): void {
	const raw = buf.join("\n").trim();
	buf.length = 0;
	if (!raw) return;
	const text = stripOuterThoughtFence(raw);
	if (text) out.push({ kind: "thought", text, summary: summarizeThought(text) });
}

function upsertAcpTool(
	out: AcpThinkingSegment[],
	title: string,
	status: StepStatus,
	isUpdate: boolean,
): void {
	const cleanTitle = title.trim();
	const name = extractToolToken(cleanTitle) || "acp_tool";
	if (isUpdate) {
		for (let i = out.length - 1; i >= 0; i -= 1) {
			const prev = out[i];
			if (prev?.kind === "acpTool" && prev.title === cleanTitle) {
				prev.status = status;
				return;
			}
		}
		for (let i = out.length - 1; i >= 0; i -= 1) {
			const prev = out[i];
			if (prev?.kind === "acpTool" && prev.name === name) {
				prev.status = status;
				return;
			}
		}
	}
	out.push({ kind: "acpTool", name, title: cleanTitle, status, detail: "" });
}

/** Parse mixed `thinking` text into ordered `thought` / `acpTool` / `acpPlan` segments. */
export function parseAcpThinking(
	raw: string,
	existingToolNames: readonly string[] = [],
): AcpThinkingSegment[] {
	const trimmed = raw.trim();
	if (!trimmed) return [];
	const existingTools = normalizeExistingTools(existingToolNames);
	const lines = stripOuterThoughtFence(trimmed).split(/\r?\n/u);
	const segments: AcpThinkingSegment[] = [];
	const thoughtBuf: string[] = [];
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		const t = line.trim();
		if (PLAN_HEAD_RE.test(t)) {
			flushThought(thoughtBuf, segments);
			const entries: AcpPlanEntry[] = [];
			while (i + 1 < lines.length) {
				const m = PLAN_ENTRY_RE.exec((lines[i + 1] ?? "").trim());
				if (!m) break;
				entries.push({ status: mapPlanStatus(m[1] ?? ""), content: (m[2] ?? "").trim() });
				i += 1;
			}
			if (entries.length > 0) {
				const active = entries.find((e) => e.status === "in_progress" || e.status === "pending");
				segments.push({
					kind: "acpPlan",
					entries,
					summary: truncateSummary(active?.content ?? entries[0]?.content ?? ""),
				});
			}
			continue;
		}
		const toolMatch = TOOL_LINE_RE.exec(t);
		const updateMatch = toolMatch ? null : TOOL_UPDATE_LINE_RE.exec(t);
		const matched = toolMatch ?? updateMatch;
		if (matched) {
			flushThought(thoughtBuf, segments);
			const title = (matched[1] ?? "").trim();
			if (!isDuplicateMcpBridgeTool(title, existingTools)) {
				upsertAcpTool(segments, title, mapToolStatus(matched[2]), Boolean(updateMatch));
			}
			continue;
		}
		thoughtBuf.push(line);
	}
	flushThought(thoughtBuf, segments);
	return segments;
}
