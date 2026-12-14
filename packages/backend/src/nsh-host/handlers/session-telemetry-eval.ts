import type { AskRequest, PermissionRequest, SessionEvent } from "@drone/shared";
import { routeHintDisplay } from "@drone/shared";
import type * as T from "../types-telemetry";
import {
	emptyByKind,
	emptySessionTelemetry,
	recomputeTelemetry,
	roundUsd,
	sanitizeSessionId,
	TELEMETRY_MAX_TURNS,
} from "./session-telemetry-store";

const BUILTIN_TOOLS = new Set(
	"read write edit bash powershell grep find ls ask_user tool_search capability_load codemode".split(" "),
);
const NEUTRAL_TOOLS = new Set(
	"read write edit bash powershell grep find ls ask_user tool_search capability_load bot_roster".split(" "),
);
const SKILL_PATH_RE = /(?:^|[/\\])skills[/\\]([a-zA-Z0-9._-]{1,80})[/\\]SKILL\.md$/i;
const DOMAIN_ALIASES = new Map([
	["knowledge", "knowledge-base"],
	["literature", "literature-web"],
	["writing", "writing-review"],
	["manuscript", "writing-review"],
	["compute", "data-compute"],
	["analysis", "data-compute"],
	["squadron", "bots"],
	["chat", "direct_chat"],
	["direct-chat", "direct_chat"],
	["none", "direct_chat"],
]);
const DOMAIN_PATTERNS: ReadonlyArray<[string, RegExp]> = [
	[
		"knowledge-base",
		/^(?:knowledge_|research_(?:read|write|search)_knowledge|research_propose_wiki|vault_|wiki_)|research-vault|knowledge|obsidian/,
	],
	[
		"literature-web",
		/^(?:literature_|citation_|research_zotero_|zotero_|pubmed_|crossref_|arxiv_|doi_|web_search)|literature|zotero|ref-verifier|citation/,
	],
	[
		"single-cell-omics",
		/^(?:analysis_run|scrna_)|single-cell|scrna|scanpy|differential-expression|deseq|rnaseq|transcriptom/,
	],
	["genomics", /^(?:omics_fetch)|genomics|phylogen|variant-call|metagenom|crispr|primer/],
	["bio-databases", /^(?:bio_db|bio_environment)|bio-databases|ncbi|uniprot|ensembl|chembl|reactome/],
	["chem-protein-drug", /chem-protein-drug|alphafold|docking|rdkit|proteom|metabolom/],
	["stats-ml", /stats-ml|nature-statistics|statistical|survival-analysis|pytorch|sklearn/],
	["imaging-medical", /^(?:show_image|ocr_image)|imaging-medical|dicom|histopathol/],
	["physics-geo-materials", /physics-geo-materials|pymatgen|remote-sensing/],
	[
		"data-compute",
		/^(?:ssh$|direct_job|compute_|task_start|task_read|codemode$)|data-compute|nextflow|snakemake|colab/,
	],
	["figures-presentation", /figures-presentation|nature-figure|figure-curator|paper2ppt/],
	[
		"writing-review",
		/^(?:manuscript_|evidence_freeze_plan|evidence_capture|deliver_files)|writing-review|nature-writing|nature-polishing|nature-reviewer|result-review|plan-conformance/,
	],
	["research-planning", /research-planning|hypothesis-generation|experimental-design|grant-proposal/],
	["lab-engineering", /lab-engineering|opentrons|benchling|protocols-io/],
	["external-apps", /^(?:mcp__|mcp:|mcp_)|external-apps|playwright|connector/],
	["bots", /^(?:subagent$|subagent_|bot_wait|bot_propose|delegate)|main-delegate|squadron|orchestrat/],
	["memory", /^(?:memory_|recall_)|^memory$/],
];

export const isRecordObj = (v: unknown): v is Record<string, unknown> =>
	Boolean(v) && typeof v === "object" && !Array.isArray(v);
export const nonNegInt = (v: unknown): number =>
	typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
const nonNegNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const normalizeDomain = (d: string): string => DOMAIN_ALIASES.get(d.toLowerCase()) ?? d.toLowerCase();

export const extractSkillSlugFromPath = (raw: unknown): string | undefined =>
	typeof raw === "string" && raw ? SKILL_PATH_RE.exec(raw.trim())?.[1] : undefined;

export function classifyToolSource(toolName: string): T.ToolSource {
	if (BUILTIN_TOOLS.has(toolName)) return "builtin";
	if (toolName.startsWith("mcp__") || toolName.startsWith("mcp:") || toolName.startsWith("mcp_"))
		return "mcp";
	return "extension";
}

export function evaluateRoutingVerdict(
	predictedDomains: readonly string[],
	actualTools: readonly string[],
	actualSkills: readonly string[],
): T.RoutingMatchVerdict {
	const predicted = predictedDomains.map(normalizeDomain);
	const inferred = new Set<string>();
	const signals = [...actualTools.filter((t) => !NEUTRAL_TOOLS.has(t)), ...actualSkills];
	for (const sig of signals) {
		const lower = sig.toLowerCase();
		for (const [domain, re] of DOMAIN_PATTERNS) if (re.test(lower)) inferred.add(domain);
	}
	if (predicted.length === 0 || predicted.every((d) => d === "direct_chat"))
		return inferred.size === 0 ? "hit" : "miss";
	if (predicted.some((d) => inferred.has(d))) return "hit";
	return inferred.size === 0 ? "unverified" : "miss";
}

export function classifyAskKind(req: AskRequest): T.ConfirmationKind {
	const title = (req.title ?? "").toLowerCase();
	if (req.proposal || /proposal|提案/.test(title)) return "proposal_review";
	if (/plan|计划/.test(title) && /freeze|冻结/.test(title)) return "plan_freeze";
	return "ask_user";
}

export function classifyPermissionKind(req: PermissionRequest): T.ConfirmationKind {
	const title = (req.title ?? "").toLowerCase();
	if (req.kind === "command") return "script_approval";
	if (/plan|计划/.test(title) && /freeze|冻结/.test(title)) return "plan_freeze";
	if (/proposal|提案/.test(title)) return "proposal_review";
	return req.kind === "path" || req.kind === "bot-definition" ? "permission" : "other";
}

type Mutable<X> = { -readonly [K in keyof X]: X[K] };
export interface ActiveTurn {
	turnIndex: number;
	timestamp: string;
	engine: T.RoutingEngine;
	predictedDomains: string[];
	predictedAction?: string;
	confidence: number | null;
	latencyMs: number | null;
	fallbackToRules: boolean;
	attemptedEngine?: string;
	selectedEngine?: string;
	reason?: string;
	actualTools: Set<string>;
	actualSkills: Set<string>;
}
export interface MutableTelemetryState {
	sessionId: string;
	title: string;
	createdAt: string;
	turns: T.RoutingTurnRecord[];
	activeTurn: ActiveTurn | null;
	tools: Map<string, { source: T.ToolSource; calls: number; failures: number; totalDurationMs: number }>;
	toolTotals: { totalCalls: number; succeededCalls: number; failedCalls: number };
	skills: Map<string, { reads: number; firstTurnIndex: number; lastReadAt: string }>;
	skillReads: number;
	memory: Mutable<T.MemoryTelemetryStats>;
	knowledge: Mutable<T.KnowledgeTelemetryStats>;
	confirmations: {
		totalPrompts: number;
		byKind: Record<T.ConfirmationKind, number>;
		approvedCount: number;
		rejectedCount: number;
	};
	usage: Mutable<T.SessionUsageTelemetryStats>;
	dirty: boolean;
}

export function toMutableState(rec: T.SessionAcceptanceTelemetry): MutableTelemetryState {
	return {
		sessionId: rec.sessionId,
		title: rec.title,
		createdAt: rec.createdAt,
		turns: [...rec.routing.turns],
		activeTurn: null,
		tools: new Map(
			rec.tools.byTool.map((x) => [
				x.name,
				{
					source: x.source,
					calls: x.calls,
					failures: x.failures,
					totalDurationMs: x.avgDurationMs * x.calls,
				},
			]),
		),
		toolTotals: {
			totalCalls: rec.tools.totalCalls,
			succeededCalls: rec.tools.succeededCalls,
			failedCalls: rec.tools.failedCalls,
		},
		skills: new Map(
			rec.skills.bySkill.map((x) => [
				x.slug,
				{ reads: x.reads, firstTurnIndex: x.firstTurnIndex, lastReadAt: x.lastReadAt },
			]),
		),
		skillReads: rec.skills.totalReads,
		memory: { ...rec.memory },
		knowledge: { ...rec.knowledge },
		confirmations: { ...rec.confirmations, byKind: Object.assign(emptyByKind(), rec.confirmations.byKind) },
		usage: { ...rec.usage },
		dirty: false,
	};
}

export function materializeTelemetry(s: MutableTelemetryState, nowIso: string): T.SessionAcceptanceTelemetry {
	const byTool = [...s.tools.entries()]
		.map(([name, a]) => ({
			name,
			source: a.source,
			calls: a.calls,
			failures: a.failures,
			avgDurationMs: a.calls > 0 ? Math.round(a.totalDurationMs / a.calls) : 0,
		}))
		.sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
	const bySkill = [...s.skills.entries()]
		.map(([slug, a]) => ({ slug, ...a }))
		.sort((a, b) => b.reads - a.reads || a.slug.localeCompare(b.slug));
	const base = emptySessionTelemetry(s.sessionId, s.title, s.createdAt);
	return recomputeTelemetry({
		...base,
		updatedAt: nowIso,
		routing: { ...base.routing, turns: s.turns.slice(-TELEMETRY_MAX_TURNS) },
		tools: { ...s.toolTotals, byTool },
		skills: { totalReads: s.skillReads, uniqueCount: bySkill.length, bySkill },
		memory: { ...s.memory },
		knowledge: { ...s.knowledge },
		confirmations: { ...s.confirmations, byKind: Object.assign(emptyByKind(), s.confirmations.byKind) },
		usage: { ...s.usage },
	});
}

export function finalizeActiveTurn(s: MutableTelemetryState): void {
	if (!s.activeTurn) return;
	const t = s.activeTurn;
	const actualTools = [...t.actualTools];
	const actualSkills = [...t.actualSkills];
	s.turns.push({
		turnIndex: t.turnIndex,
		timestamp: t.timestamp,
		engine: t.engine,
		predictedDomains: t.predictedDomains,
		...(t.predictedAction ? { predictedAction: t.predictedAction } : {}),
		confidence: t.confidence,
		latencyMs: t.latencyMs,
		fallbackToRules: t.fallbackToRules,
		...(t.attemptedEngine ? { attemptedEngine: t.attemptedEngine } : {}),
		...(t.selectedEngine ? { selectedEngine: t.selectedEngine } : {}),
		...(t.reason ? { reason: t.reason } : {}),
		actualTools,
		actualSkills,
		matchVerdict: evaluateRoutingVerdict(t.predictedDomains, actualTools, actualSkills),
	});
	if (s.turns.length > TELEMETRY_MAX_TURNS) s.turns.splice(0, s.turns.length - TELEMETRY_MAX_TURNS);
	s.activeTurn = null;
}

export function recordSkillHit(s: MutableTelemetryState, slug: string): void {
	const safeSlug = sanitizeSessionId(slug);
	if (!safeSlug) return;
	const nowIso = new Date().toISOString();
	const prev = s.skills.get(safeSlug);
	if (prev) {
		prev.reads += 1;
		prev.lastReadAt = nowIso;
	} else {
		s.skills.set(safeSlug, {
			reads: 1,
			firstTurnIndex: s.activeTurn?.turnIndex ?? (s.turns.at(-1)?.turnIndex ?? 0) + 1,
			lastReadAt: nowIso,
		});
	}
	s.skillReads += 1;
	s.activeTurn?.actualSkills.add(safeSlug);
}

export function applyMessageEnd(s: MutableTelemetryState, msg: Record<string, unknown>): void {
	const hint = routeHintDisplay(msg);
	if (hint) {
		finalizeActiveTurn(s);
		const d = isRecordObj(msg.details) ? msg.details : {};
		const engine: T.RoutingEngine =
			hint.route.engine === "laya-local"
				? "laya-local"
				: hint.route.source === "rule"
					? "rules"
					: hint.route.source === "jev"
						? "model"
						: "unknown";
		const actionRaw = d.action ?? d.category ?? d.suggestedBot;
		const latencyMs =
			typeof d.latencyMs === "number" && Number.isFinite(d.latencyMs) && d.latencyMs >= 0
				? Math.round(d.latencyMs)
				: null;
		const tsMs = Number.isFinite(hint.timestamp) && hint.timestamp > 0 ? hint.timestamp : Date.now();
		const tsDate = new Date(tsMs);
		const timestamp = Number.isFinite(tsDate.getTime()) ? tsDate.toISOString() : new Date().toISOString();
		s.activeTurn = {
			turnIndex: (s.turns.at(-1)?.turnIndex ?? 0) + 1,
			timestamp,
			engine,
			predictedDomains: [...hint.route.domains],
			...(typeof actionRaw === "string" && actionRaw.trim()
				? { predictedAction: actionRaw.trim().slice(0, 64) }
				: {}),
			confidence: hint.route.confidence,
			latencyMs,
			fallbackToRules: d.fallbackToRules === true || d.fallbackUsed === true || d.fallback === true,
			...(typeof d.attemptedEngine === "string" && d.attemptedEngine.trim()
				? { attemptedEngine: d.attemptedEngine.trim().slice(0, 64) }
				: {}),
			...(typeof d.selectedEngine === "string" && d.selectedEngine.trim()
				? { selectedEngine: d.selectedEngine.trim().slice(0, 64) }
				: {}),
			...(typeof d.reason === "string" && d.reason.trim() ? { reason: d.reason.trim().slice(0, 64) } : {}),
			actualTools: new Set(),
			actualSkills: new Set(),
		};
		return;
	}
	if (msg.role !== "assistant" || !isRecordObj(msg.usage)) return;
	const u = msg.usage;
	const [input, output, cacheRead] = [nonNegInt(u.input), nonNegInt(u.output), nonNegInt(u.cacheRead)];
	const total = nonNegInt(u.totalTokens) || input + output + cacheRead + nonNegInt(u.cacheWrite);
	const cost =
		typeof u.cost === "number" ? nonNegNum(u.cost) : isRecordObj(u.cost) ? nonNegNum(u.cost.total) : 0;
	if (total === 0 && cost === 0) return;
	s.usage.requests += 1;
	s.usage.totalTokens += total;
	s.usage.inputTokens += input;
	s.usage.outputTokens += output;
	s.usage.cacheReadTokens += cacheRead;
	s.usage.costUsd = roundUsd(s.usage.costUsd + cost);
}

export function applyToolEnd(
	s: MutableTelemetryState,
	event: Extract<SessionEvent, { type: "tool_execution_end" }>,
	pending: { startedAt: number; skillRecorded: boolean } | undefined,
): void {
	const name = event.toolName;
	const agg = s.tools.get(name) ?? {
		source: classifyToolSource(name),
		calls: 0,
		failures: 0,
		totalDurationMs: 0,
	};
	agg.calls += 1;
	if (event.isError) agg.failures += 1;
	agg.totalDurationMs += pending ? Math.max(0, Date.now() - pending.startedAt) : 0;
	s.tools.set(name, agg);
	s.toolTotals.totalCalls += 1;
	if (event.isError) s.toolTotals.failedCalls += 1;
	else s.toolTotals.succeededCalls += 1;
	s.activeTurn?.actualTools.add(name);
	const rawDetails = (event.result as { details?: unknown } | undefined)?.details;
	const details = isRecordObj(rawDetails) ? rawDetails : undefined;
	if (name === "read" && !pending?.skillRecorded) {
		const slug = extractSkillSlugFromPath(details?.path ?? details?.filePath);
		if (slug) recordSkillHit(s, slug);
	}
	if (event.isError) return;
	if (name === "memory_save" && details?.action === "read") {
		s.memory.recallTriggers += 1;
		s.memory.recalledItems += 1;
	} else if (name === "memory_save" && details?.action === "propose") s.memory.proposalTriggers += 1;
	else if (/^(?:research_(?:read|search)_knowledge|knowledge_(?:read|search)|vault_search)$/.test(name)) {
		s.knowledge.recallTriggers += 1;
		s.knowledge.recalledNotes += nonNegInt(details?.count ?? details?.hitCount) || 1;
	} else if (/^(?:research_propose_wiki|knowledge_propose_)/.test(name))
		s.knowledge.wikiProposalTriggers += 1;
}

export const summarizeTelemetry = (r: T.SessionAcceptanceTelemetry): T.SessionTelemetrySummary => ({
	sessionId: r.sessionId,
	title: r.title,
	updatedAt: r.updatedAt,
	routingAccuracy: r.routing.accuracy,
	routingTurns: r.routing.totalTurns,
	totalToolCalls: r.tools.totalCalls,
	skillReads: r.skills.totalReads,
	memoryRecalls: r.memory.recallTriggers,
	knowledgeRecalls: r.knowledge.recallTriggers,
	confirmationsTotal: r.confirmations.totalPrompts,
	cacheHitRate: r.usage.cacheHitRate,
	costUsd: r.usage.costUsd,
});

function sanitizeMarkdownCell(raw: unknown): string {
	return (typeof raw === "string" ? raw : "")
		.replaceAll(/[\p{Cc}\u2028\u2029]/gu, " ")
		.replaceAll("\\", "\\\\")
		.replaceAll("|", "\\|")
		.replaceAll("`", "\\`")
		.trim();
}

export function formatTelemetryMarkdown(sessions: readonly T.SessionAcceptanceTelemetry[]): string {
	const pct = (v: number | null) => (v === null || !Number.isFinite(v) ? "N/A" : `${(v * 100).toFixed(1)}%`);
	const usd = (v: number) => (Number.isFinite(v) ? v.toFixed(4) : "0.0000");
	return [
		"| Session | Title | Laya Accuracy | Turns | Tools (Fail) | Skills | Memory (R/P) | Knowledge (R/P) | Prompts | Cache Hit | Cost ($) |",
		"| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
		...sessions.map(
			(s) =>
				`| \`${s.sessionId}\` | ${sanitizeMarkdownCell(s.title)} | ${pct(s.routing.accuracy)} (${s.routing.hits}/${s.routing.evaluatedTurns}) | ${s.routing.totalTurns} | ${s.tools.totalCalls} (${s.tools.failedCalls}) | ${s.skills.totalReads}/${s.skills.uniqueCount} | ${s.memory.recallTriggers}/${s.memory.proposalTriggers} | ${s.knowledge.recallTriggers}/${s.knowledge.wikiProposalTriggers} | ${s.confirmations.totalPrompts} | ${pct(s.usage.cacheHitRate)} | ${usd(s.usage.costUsd)} |`,
		),
	].join("\n");
}
