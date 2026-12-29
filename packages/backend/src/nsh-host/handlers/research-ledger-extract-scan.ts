import { createHash } from "node:crypto";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type {
	ExecutionFactStatus,
	ResearchLedgerFindingCitation,
	ResearchLedgerNullCheck,
	ResearchLedgerTrackedFileRole,
	ResearchLedgerVerdict,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { asRecord, ownProp } from "./research-ledger-actions";

const ANALYSIS_TOOLS = new Set(["analysis_run", "discovery_execute_kernel", "evidence_capture"]);
const SUBAGENT_TOOLS = new Set(["subagent", "bot_report", "bot_dispatch"]);
const LIT_TOOL_RE = /^(?:literature_|research_read_source|citation_verify|pubmed_|openalex_)/i;
const SCI_BIN_SET = new Set([
	"rscript",
	"r",
	"python",
	"python3",
	"snakemake",
	"nextflow",
	"quarto",
	"jupyter",
]);
const WRAPPER_BIN_SET = new Set(["env", "time", "nice", "nohup"]);
const ENV_RUNNERS = new Set(["conda", "mamba", "micromamba", "uv", "poetry"]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const METRIC_RE =
	/\b(?:p[-_ ]?(?:val|value|adj)|fdr|bh[-_ ]?fdr|q[-_ ]?val(?:ue)?|log2?fc|auc|r\^?2)\s*[=<>:]\s*[-+]?[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?/gi;
const PATH_RE = /(?<![A-Za-z0-9_./-])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z0-9]{1,8})\b/g;
const PMID_RE = /\bPMID\s*:?\s*(\d{5,10})\b/gi;
const DOI_RE = /\b(?:doi\s*:?\s*)?(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)/gi;

function splitUnquotedSegments(cmd: string): string[] {
	const segments: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < cmd.length; i += 1) {
		const ch = cmd[i] as string;
		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < cmd.length) {
				cur += ch + (cmd[i + 1] as string);
				i += 1;
				continue;
			}
			if (ch === quote) quote = null;
			cur += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			cur += ch;
		} else if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
		} else if (ch === "#" && (i === 0 || /\s/.test(cmd[i - 1] ?? ""))) {
			break;
		} else {
			cur += ch;
		}
	}
	if (cur.trim()) segments.push(cur.trim());
	return segments;
}

function isScientificCommand(cmd: string): boolean {
	for (const seg of splitUnquotedSegments(cmd)) {
		const tokens = seg.split(/\s+/).filter(Boolean);
		let i = 0;
		while (i < tokens.length && ENV_ASSIGN_RE.test(tokens[i] as string)) i += 1;
		while (i < tokens.length && WRAPPER_BIN_SET.has((tokens[i] as string).toLowerCase())) i += 1;
		const head = tokens[i];
		if (!head) continue;
		const bin = (head.split("/").pop() ?? head).toLowerCase();
		if (SCI_BIN_SET.has(bin)) return true;
		if (ENV_RUNNERS.has(bin) && tokens[i + 1]?.toLowerCase() === "run") {
			let j = i + 2;
			while (j < tokens.length && (tokens[j] as string).startsWith("-")) {
				j += tokens[j] === "-n" || tokens[j] === "--name" || tokens[j] === "-p" ? 2 : 1;
			}
			const sub = (tokens[j]?.split("/").pop() ?? "").toLowerCase();
			if (SCI_BIN_SET.has(sub)) return true;
		}
	}
	return false;
}

export interface SessionDraftFinding {
	readonly key: string;
	readonly claim: string;
	readonly paths: readonly { readonly path: string; readonly role: ResearchLedgerTrackedFileRole }[];
	readonly citations: readonly ResearchLedgerFindingCitation[];
	readonly execution: ExecutionFactStatus;
	readonly explanation: "draft" | "deferred";
	readonly verdict?: ResearchLedgerVerdict;
	readonly statisticalSummary?: string;
	readonly nullCheck?: Omit<ResearchLedgerNullCheck, "id" | "recordedAt">;
}

interface ScanState {
	readonly outputs: Map<string, ResearchLedgerTrackedFileRole>;
	readonly scripts: Map<string, ExecutionFactStatus>;
	readonly metrics: Set<string>;
	readonly citations: Map<string, ResearchLedgerFindingCitation>;
	readonly drafts: SessionDraftFinding[];
	readonly calls: Map<string, { name: string; input: Record<string, unknown> }>;
	execution: ExecutionFactStatus;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function safeRel(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const norm = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
	const bad = !norm || norm.startsWith("/") || hasControlChar(norm) || /^[A-Za-z]:/.test(norm);
	return bad || norm.split("/").some((s) => !s || s === "." || s === ".." || s === ".pi" || s === ".git")
		? null
		: norm;
}

function roleOf(rel: string, kind?: string): ResearchLedgerTrackedFileRole | null {
	if (kind === "figure" || kind === "report") return kind;
	if (kind === "table" || kind === "data") return "table_output";
	if (/\.(?:png|svg|pdf|jpe?g|webp)$/i.test(rel)) return "figure";
	if (/\.(?:csv|tsv|xlsx?|parquet)$/i.test(rel)) return "table_output";
	if (/\.(?:py|r|qmd|ipynb|sh|jl)$/i.test(rel)) return "script";
	return /\.(?:md|html|docx)$/i.test(rel) ? "report" : null;
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((b) => String(asRecord(b)?.text ?? "")).join("\n");
}

function addDelivered(
	outputs: Map<string, ResearchLedgerTrackedFileRole>,
	box: Record<string, unknown> | null,
): void {
	const list = box ? (ownProp(box, "files") ?? ownProp(box, "artifacts")) : null;
	if (!Array.isArray(list)) return;
	for (const item of list) {
		const rec = asRecord(item);
		const rel = safeRel(
			typeof item === "string" ? item : rec ? (ownProp(rec, "relativePath") ?? ownProp(rec, "path")) : null,
		);
		const kind = rec ? ownProp(rec, "kind") : undefined;
		const role = rel ? roleOf(rel, typeof kind === "string" ? kind : undefined) : null;
		if (rel && role && outputs.size < 24) outputs.set(rel, role);
	}
}

function parseSubagent(
	details: Record<string, unknown> | null,
	sid: string,
	idx: number,
): SessionDraftFinding | null {
	if (!details) return null;
	const v = ownProp(details, "scientificVerdict");
	if (v !== "signal_detected" && v !== "no_signal_detected" && v !== "not_tested") return null;
	const rawArtifacts = ownProp(details, "artifacts");
	const paths = (Array.isArray(rawArtifacts) ? rawArtifacts : [])
		.map((a) => safeRel(typeof a === "string" ? a : ownProp(asRecord(a) ?? {}, "path")))
		.filter((p): p is string => p !== null)
		.map((path) => ({ path, role: roleOf(path) ?? ("report" as const) }));
	const nc = asRecord(ownProp(details, "nullComparison")) ?? asRecord(ownProp(details, "nullCheck"));
	const ncMethod = nc ? ownProp(nc, "method") : undefined;
	const ncPassed = nc ? ownProp(nc, "passed") : undefined;
	const ncPerms = nc ? ownProp(nc, "permutations") : undefined;
	const ncEmpP = nc ? ownProp(nc, "empiricalP") : undefined;
	const ncUnit = nc ? ownProp(nc, "independentUnit") : undefined;
	const ncMde = nc ? ownProp(nc, "mdeSummary") : undefined;
	const nullCheck =
		nc &&
		typeof ncMethod === "string" &&
		ncMethod.trim() &&
		!hasControlChar(ncMethod) &&
		typeof ncPassed === "boolean"
			? {
					independentUnit:
						typeof ncUnit === "string" && ncUnit.trim() && !hasControlChar(ncUnit)
							? ncUnit.trim().slice(0, 160)
							: "session_unit",
					method: ncMethod.trim().slice(0, 160),
					permutations:
						typeof ncPerms === "number" && Number.isSafeInteger(ncPerms) && ncPerms >= 0 ? ncPerms : 0,
					...(typeof ncEmpP === "number" && Number.isFinite(ncEmpP) && ncEmpP >= 0 && ncEmpP <= 1
						? { empiricalP: ncEmpP }
						: {}),
					...(typeof ncMde === "string" && ncMde.trim() && !hasControlChar(ncMde)
						? { mdeSummary: ncMde.trim().slice(0, 240) }
						: {}),
					passed: ncPassed,
				}
			: undefined;
	const rawId = ownProp(details, "handoffId");
	const id = typeof rawId === "string" && rawId ? rawId : `sub-${idx}`;
	const rawSummary = ownProp(details, "summary");
	const claim = (typeof rawSummary === "string" && rawSummary.trim()) || `Subagent report (${v})`;
	const subFailed = ownProp(details, "verdict") === "fail" || ownProp(details, "status") === "failed";
	const execution: ExecutionFactStatus = subFailed
		? "failed"
		: v === "not_tested" && !nullCheck
			? "unknown"
			: "passed";
	const key = sha(`session_extract\0${sid}\0subagent\0${id}`);
	return {
		key,
		claim: claim.slice(0, 500),
		paths,
		citations: [],
		execution,
		explanation: "draft",
		verdict: v,
		...(nullCheck ? { nullCheck } : {}),
	};
}

function collectCitations(state: ScanState, text: string, tool: string, now: string): void {
	const snippet = text.replaceAll(/\s+/g, " ").trim().slice(0, 200);
	const refs = [
		...[...text.matchAll(PMID_RE)].map((m) => `pmid:${m[1]}`),
		...[...text.matchAll(DOI_RE)].map((m) => `doi:${(m[1] ?? "").replace(/[.,;)\]]+$/, "")}`),
	];
	for (const refId of refs) {
		if (state.citations.has(refId) || state.citations.size >= 16) continue;
		state.citations.set(refId, {
			refId,
			snippet: snippet || refId,
			validationStatus: "unchecked",
			...(LIT_TOOL_RE.test(tool) ? { matchedSource: "session_cache" as const } : {}),
			checkedAt: now,
		});
	}
}

function processToolResult(
	state: ScanState,
	msg: Record<string, unknown>,
	sid: string,
	idx: number,
	now: string,
): void {
	const call = typeof msg.toolCallId === "string" ? state.calls.get(msg.toolCallId) : undefined;
	const tool = typeof msg.toolName === "string" ? msg.toolName : (call?.name ?? "");
	const details = asRecord(msg.details);
	const text = contentText(msg.content);
	const isError = msg.isError === true;
	if (tool === "deliver_files" && !isError) {
		addDelivered(state.outputs, details);
		return;
	}
	if (SUBAGENT_TOOLS.has(tool) && !isError) {
		const sub = parseSubagent(details, sid, idx);
		if (sub) state.drafts.push(sub);
		return;
	}
	if (!isError && LIT_TOOL_RE.test(tool)) collectCitations(state, text, tool, now);
	if (tool !== "bash" && !ANALYSIS_TOOLS.has(tool)) return;
	const cmd = typeof call?.input.command === "string" ? call.input.command : "";
	const isVerifiedExec = ANALYSIS_TOOLS.has(tool) || isScientificCommand(cmd);
	if (!isVerifiedExec) return;
	for (const m of text.matchAll(METRIC_RE)) if (state.metrics.size < 8) state.metrics.add(m[0].trim());
	for (const m of `${cmd}\n${text}`.matchAll(PATH_RE)) {
		const rel = safeRel(m[1]);
		const role = rel ? roleOf(rel) : null;
		if (!rel || !role) continue;
		if (role === "script" && state.scripts.size < 24) {
			state.scripts.set(rel, isError || state.scripts.get(rel) === "failed" ? "failed" : "passed");
		} else if (role !== "script" && state.outputs.size < 24) state.outputs.set(rel, role);
	}
	addDelivered(state.outputs, details);
	state.execution = isError || state.execution === "failed" ? "failed" : "passed";
}

export function scanSessionMessagesForDrafts(
	messages: readonly Record<string, unknown>[],
	sid: string,
	now: string,
): SessionDraftFinding[] {
	const state: ScanState = {
		outputs: new Map(),
		scripts: new Map(),
		metrics: new Set(),
		citations: new Map(),
		drafts: [],
		calls: new Map(),
		execution: "not_run",
	};
	for (const [i, msg] of messages.entries()) {
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const b of msg.content.map(asRecord)) {
				if (
					b &&
					(b.type === "toolCall" || b.type === "tool_use") &&
					typeof b.id === "string" &&
					typeof b.name === "string"
				) {
					state.calls.set(b.id, { name: b.name, input: asRecord(b.arguments) ?? asRecord(b.input) ?? {} });
				}
			}
		} else if (msg.role === "toolResult" || msg.role === "tool") processToolResult(state, msg, sid, i, now);
	}
	const hasAnalysis = state.outputs.size > 0 || state.scripts.size > 0 || state.metrics.size > 0;
	const cites = [...state.citations.values()];
	if (!hasAnalysis && (state.drafts.length > 0 || cites.length === 0)) return state.drafts;
	const paths = [...new Set([...state.outputs.keys(), ...state.scripts.keys()])]
		.sort()
		.map((path) => ({ path, role: state.outputs.get(path) ?? ("script" as const) }));
	const claim = hasAnalysis
		? `Session ${sid}: extracted ${paths.length} artifact/script(s)${state.metrics.size ? ` (${[...state.metrics].slice(0, 3).join(", ")})` : ""}`
		: `Session ${sid}: extracted ${cites.length} literature reference(s)`;
	const keySeed = `session_extract\0${sid}\0main\0${paths.map((p) => p.path).join("|")}\0${cites
		.map((c) => c.refId)
		.sort()
		.join("|")}`;
	state.drafts.push({
		key: sha(keySeed),
		claim: claim.slice(0, 800),
		paths,
		citations: cites,
		execution: hasAnalysis ? state.execution : "not_run",
		explanation: "deferred",
		...(state.metrics.size ? { statisticalSummary: [...state.metrics].join("; ").slice(0, 300) } : {}),
	});
	return state.drafts;
}
