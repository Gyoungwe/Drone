import type { RecallCandidateItem, RecallOutcomeEvent } from "@gyoungwe/drone-harness";
import type { CorpusEngine, CorpusErrorKind } from "../decisions/corpus-schema";
import { doubleScrubText } from "../decisions/corpus-store";
import { type DecisionQuestionId, isDecisionQuestionId } from "../decisions/questions";
import type { ExternalDecisionRecord } from "../decisions/teacher-judge";

export const MAX_VAULT_CANDIDATES = 12;
const MAX_SNIPPET_CHARS = 200;

const VALID_ACTIONS = new Set(["accepted", "edited", "rejected", "overridden", "ignored", "dismissed"]);
const VALID_REASONS = new Set([
	"disabled",
	"no-key",
	"local-not-installed",
	"network",
	"timeout",
	"http-error",
	"low-confidence",
]);
export const isObj = (v: unknown): v is Record<string, unknown> =>
	v !== null && typeof v === "object" && !Array.isArray(v);
export const trimStr = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

function parseErrorKind(value: unknown): CorpusErrorKind | undefined {
	switch (value) {
		case "timeout":
		case "budget_exhausted":
		case "parse_error":
		case "model_unavailable":
		case "aborted":
		case "unknown":
			return value;
		default:
			return undefined;
	}
}

function parseDomains(value: unknown): string[] | undefined {
	const values = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
	const domains = [...new Set(values.filter((item): item is string => typeof item === "string"))]
		.filter((item) => /^[a-z0-9][a-z0-9-]{0,63}$/i.test(item))
		.slice(0, 16);
	return domains.length > 0 ? domains : undefined;
}

export function hasBoundVault(binding: unknown): boolean {
	if (!isObj(binding) || binding.state === "unconfigured" || binding.bound === false) return false;
	if (binding.state === "bound" || binding.bound === true) return true;
	if (["vault", "vaultRoot", "root", "dir", "vaultId", "path"].some((k) => Boolean(trimStr(binding[k])))) {
		return true;
	}
	return isObj(binding.binding) && hasBoundVault(binding.binding);
}

export function extractBindingRevision(binding: unknown): number | undefined {
	if (!isObj(binding)) return undefined;
	if (typeof binding.revision === "number" && Number.isFinite(binding.revision)) return binding.revision;
	return isObj(binding.binding) ? extractBindingRevision(binding.binding) : undefined;
}

function extractRawHits(raw: unknown): unknown[] {
	if (Array.isArray(raw)) return raw;
	if (!isObj(raw)) return [];
	for (const key of ["hits", "results", "items", "notes"]) {
		if (Array.isArray(raw[key])) return raw[key] as unknown[];
	}
	return [];
}

export function normalizeVaultCandidates(raw: unknown, limit: number): RecallCandidateItem[] {
	const out: RecallCandidateItem[] = [];
	const cap = Math.min(MAX_VAULT_CANDIDATES, Math.max(1, limit));
	for (const hit of extractRawHits(raw)) {
		if (out.length >= cap) break;
		if (!isObj(hit)) continue;
		const path = trimStr(hit.path);
		const title = trimStr(hit.title);
		const scope = hit.scope === "project" || hit.scope === "shared" ? hit.scope : undefined;
		const matchedScope =
			hit.matchedScope === "project" || hit.matchedScope === "shared" || hit.matchedScope === "other-project"
				? hit.matchedScope
				: undefined;
		const projectId = trimStr(hit.projectId);
		const lexicalScore =
			typeof hit.lexicalScore === "number" && Number.isFinite(hit.lexicalScore)
				? hit.lexicalScore
				: undefined;
		const projectTag = trimStr(hit.projectTag);
		const projectPath = trimStr(hit.projectPath) || trimStr(hit.projectRoot) || trimStr(hit.cwd);
		const id = trimStr(hit.id) || path || title;
		if (!id) continue;
		const rawSnippet =
			[hit.snippet, hit.excerpt, hit.summary, hit.text].find(
				(v): v is string => typeof v === "string" && v.length > 0,
			) ||
			title ||
			path ||
			id;
		out.push({
			id: doubleScrubText(id, 120),
			...(title ? { title: doubleScrubText(title, 120) } : {}),
			...(path ? { path: doubleScrubText(path, 160) } : {}),
			...(scope ? { scope } : {}),
			...(matchedScope ? { matchedScope } : {}),
			...(projectId ? { projectId: doubleScrubText(projectId, 120) } : {}),
			...(lexicalScore !== undefined ? { lexicalScore } : {}),
			...(projectTag ? { projectTag: doubleScrubText(projectTag, 240) } : {}),
			...(projectPath ? { projectPath: doubleScrubText(projectPath, 500) } : {}),
			summary: doubleScrubText(rawSnippet, MAX_SNIPPET_CHARS),
			source: "vault",
		});
	}
	return out;
}

export type ParsedOutcome = {
	question: DecisionQuestionId;
	traceId: string;
	outcome: Omit<RecallOutcomeEvent, "v" | "traceId" | "question" | "licenseTier">;
};

function parseVerdicts(raw: Record<string, unknown>) {
	const out: Record<string, readonly [boolean | string | number, number | null]> = {};
	for (const [key, entry] of Object.entries(raw)) {
		if (!Array.isArray(entry) || entry.length !== 2) return undefined;
		const [val, conf] = entry;
		const okVal = typeof val === "boolean" || typeof val === "string" || Number.isFinite(val);
		if (!okVal || (conf !== null && !Number.isFinite(conf))) return undefined;
		out[key] = [val as boolean | string | number, conf as number | null];
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function parseCorpusEvent(raw: unknown): ExternalDecisionRecord | undefined {
	if (!isObj(raw) || raw.v !== 1 || !isObj(raw.input) || !isObj(raw.jev) || !isObj(raw.jev.verdicts)) {
		return undefined;
	}
	const traceId = trimStr(raw.traceId);
	const model = trimStr(raw.jev.model);
	if (!traceId || !model || typeof raw.question !== "string" || !isDecisionQuestionId(raw.question)) {
		return undefined;
	}
	const { source, reason } = raw.jev;
	if (
		(source !== "model" && source !== "fallback") ||
		(reason !== undefined && !VALID_REASONS.has(String(reason)))
	) {
		return undefined;
	}
	const verdicts = parseVerdicts(raw.jev.verdicts);
	if (!verdicts) return undefined;
	const rawMinConfidence = Number.isFinite(raw.rawMinConfidence)
		? (raw.rawMinConfidence as number)
		: undefined;
	const latencyMs =
		typeof raw.latencyMs === "number" && Number.isFinite(raw.latencyMs) && raw.latencyMs >= 0
			? Math.round(raw.latencyMs)
			: undefined;
	const engine: CorpusEngine =
		raw.jev.engine === "laya-local" || raw.jev.engine === "hosted-jev" || raw.jev.engine === "rule"
			? raw.jev.engine
			: model.startsWith("laya-local/")
				? "laya-local"
				: "hosted-jev";
	const rawConfidences = isObj(raw.rawConfidences)
		? Object.fromEntries(
				Object.entries(raw.rawConfidences).filter(
					(e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]),
				),
			)
		: undefined;
	const errorKind = parseErrorKind(raw.errorKind);
	const domain = parseDomains(raw.domain);
	return {
		traceId,
		question: raw.question,
		input: raw.input,
		jev: {
			model,
			engine,
			source,
			...(typeof reason === "string" ? { reason: reason as ExternalDecisionRecord["jev"]["reason"] } : {}),
			verdicts,
		},
		...(latencyMs !== undefined ? { latencyMs } : {}),
		...(rawMinConfidence !== undefined ? { rawMinConfidence } : {}),
		...(rawConfidences && Object.keys(rawConfidences).length > 0 ? { rawConfidences } : {}),
		...(errorKind ? { errorKind } : {}),
		...(domain && domain.length > 0 ? { domain } : {}),
	};
}

export function parseOutcomeEvent(raw: unknown): ParsedOutcome | undefined {
	const traceId = isObj(raw) && raw.v === 1 ? trimStr(raw.traceId) : undefined;
	if (!isObj(raw) || !traceId || typeof raw.question !== "string" || !isDecisionQuestionId(raw.question)) {
		return undefined;
	}
	const outcome: Record<string, unknown> = {};
	for (const flag of ["calledKnowledgeSearch", "calledHarnessRecall", "calledTemporalRecall"] as const) {
		if (typeof raw[flag] === "boolean") outcome[flag] = raw[flag];
	}
	if (Array.isArray(raw.citedCandidates)) {
		outcome.citedCandidates = raw.citedCandidates.filter((item): item is string => typeof item === "string");
	}
	if (isObj(raw.candidateSlots)) {
		const slots = Object.fromEntries(
			Object.entries(raw.candidateSlots).filter((e): e is [string, string] => typeof e[1] === "string"),
		);
		if (Object.keys(slots).length > 0) outcome.candidateSlots = slots;
	}
	if (raw.userAction === null || (typeof raw.userAction === "string" && VALID_ACTIONS.has(raw.userAction))) {
		outcome.userAction = raw.userAction;
	}
	const targetRoute = trimStr(raw.targetRoute);
	if (targetRoute) outcome.targetRoute = targetRoute;
	return Object.keys(outcome).length > 0
		? { question: raw.question, traceId, outcome: outcome as ParsedOutcome["outcome"] }
		: undefined;
}

export function formatProposalNotice(traceId: string, worthMemory: boolean, worthVault: boolean): string {
	const targets = [worthMemory ? "MEMORY.md" : "", worthVault ? "知识库候选卡片" : ""].filter(Boolean);
	return `本轮对话产生可沉淀建议（${targets.join(" / ")}，提案 ID: ${traceId.slice(0, 8)}），需您确认后才会写入。`;
}
