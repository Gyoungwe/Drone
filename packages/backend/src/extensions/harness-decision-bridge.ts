import {
	DECISION_CORPUS_CHANNEL,
	MEMORY_PROPOSAL_CHANNEL,
	RECALL_CANDIDATES_CHANNEL,
	RECALL_OUTCOME_CHANNEL,
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	type RecallOutcomeEvent,
} from "@gyoungwe/drone-harness";
import { doubleScrubText } from "../decisions/corpus-store";
import type { DecisionPoint } from "../decisions/decision-point";
import { type DecisionQuestionId, isDecisionQuestionId } from "../decisions/questions";
import type { ExternalDecisionRecord } from "../decisions/teacher-judge";
import type { EventBus } from "../session-engine/sdk";
import type { KnowledgeReader } from "./knowledge-reader";

const DEFAULT_VAULT_TIMEOUT_MS = 1_500;
const MAX_VAULT_CANDIDATES = 12;
const MAX_SNIPPET_CHARS = 200;
const MAX_PENDING_PROPOSALS = 50;
const MAX_PENDING_CAPTURES = 256;

export interface PendingMemoryProposal {
	readonly sessionId: string;
	readonly cwd: string;
	readonly traceId: string;
	readonly worthMemory: boolean;
	readonly worthVault: boolean;
	readonly createdAt: number;
	readonly suggestedTitle?: string;
	readonly suggestedContent?: string;
}

export interface HarnessDecisionBridgeDeps {
	readonly decisionModel?: Partial<Pick<DecisionPoint, "recordExternalDecision" | "recordOutcome">>;
	readonly knowledge?: Pick<KnowledgeReader, "query">;
	readonly onMemoryProposal?: (proposal: PendingMemoryProposal) => void;
	readonly notifyProposal?: (message: string) => void;
	readonly vaultTimeoutMs?: number;
}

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

const isObj = (v: unknown): v is Record<string, unknown> =>
	v !== null && typeof v === "object" && !Array.isArray(v);
const trimStr = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

function withTimeout<T>(work: (isExpired: () => boolean) => Promise<T>, ms: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let expired = false;
	const deadline = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => {
			expired = true;
			resolve(undefined);
		}, ms);
	});
	const run = Promise.resolve()
		.then(() => work(() => expired))
		.catch(() => undefined);
	return Promise.race([run, deadline]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

function hasBoundVault(binding: unknown): boolean {
	if (!isObj(binding) || binding.state === "unconfigured" || binding.bound === false) return false;
	if (binding.state === "bound" || binding.bound === true) return true;
	if (["vault", "vaultRoot", "root", "dir", "vaultId", "path"].some((k) => Boolean(trimStr(binding[k])))) {
		return true;
	}
	return isObj(binding.binding) && hasBoundVault(binding.binding);
}

function extractBindingRevision(binding: unknown): number | undefined {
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

function normalizeVaultCandidates(raw: unknown, limit: number): RecallCandidateItem[] {
	const out: RecallCandidateItem[] = [];
	const cap = Math.min(MAX_VAULT_CANDIDATES, Math.max(1, limit));
	for (const hit of extractRawHits(raw)) {
		if (out.length >= cap) break;
		if (!isObj(hit)) continue;
		const path = trimStr(hit.path);
		const title = trimStr(hit.title);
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
			summary: doubleScrubText(rawSnippet, MAX_SNIPPET_CHARS),
			source: "vault",
		});
	}
	return out;
}

type ParsedOutcome = {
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

function parseCorpusEvent(raw: unknown): ExternalDecisionRecord | undefined {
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
	const engine =
		raw.jev.engine === "laya-local" || raw.jev.engine === "hosted-jev"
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
	};
}

function parseOutcomeEvent(raw: unknown): ParsedOutcome | undefined {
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

function formatProposalNotice(traceId: string, worthMemory: boolean, worthVault: boolean): string {
	const targets = [worthMemory ? "MEMORY.md" : "", worthVault ? "知识库候选卡片" : ""].filter(Boolean);
	return `本轮对话产生可沉淀建议（${targets.join(" / ")}，提案 ID: ${traceId.slice(0, 8)}），需您确认后才会写入。`;
}

/** Bounded in-memory queue for pending memory/vault write proposals; never mutates Vault or MEMORY.md. */
export class MemoryProposalQueue {
	private readonly items: PendingMemoryProposal[] = [];

	add(proposal: PendingMemoryProposal): void {
		const idx = this.items.findIndex((p) => p.traceId === proposal.traceId);
		if (idx >= 0) this.items.splice(idx, 1);
		this.items.push(proposal);
		if (this.items.length > MAX_PENDING_PROPOSALS)
			this.items.splice(0, this.items.length - MAX_PENDING_PROPOSALS);
	}

	remove(traceId: string): boolean {
		const idx = this.items.findIndex((p) => p.traceId === traceId);
		if (idx < 0) return false;
		this.items.splice(idx, 1);
		return true;
	}

	list(): readonly PendingMemoryProposal[] {
		return [...this.items];
	}
}

function onCorpusChannel(
	bus: EventBus,
	deps: HarnessDecisionBridgeDeps,
	pendingCaptures: Map<string, Promise<unknown>>,
): () => void {
	return bus.on(DECISION_CORPUS_CHANNEL, (raw) => {
		const record = parseCorpusEvent(raw);
		const recordExternal = deps.decisionModel?.recordExternalDecision;
		if (!record || !recordExternal) return;
		const key = `${record.question}:${record.traceId}`;
		const task = Promise.resolve(pendingCaptures.get(key))
			.catch(() => undefined)
			.then(() => recordExternal(record))
			.catch(() => undefined)
			.finally(() => {
				if (pendingCaptures.get(key) === task) pendingCaptures.delete(key);
			});
		if (!pendingCaptures.has(key) && pendingCaptures.size >= MAX_PENDING_CAPTURES) {
			const oldest = pendingCaptures.keys().next().value;
			if (oldest !== undefined) pendingCaptures.delete(oldest);
		}
		pendingCaptures.set(key, task);
	});
}

function onOutcomeChannel(
	bus: EventBus,
	deps: HarnessDecisionBridgeDeps,
	pendingCaptures: Map<string, Promise<unknown>>,
): () => void {
	return bus.on(RECALL_OUTCOME_CHANNEL, (raw) => {
		const parsed = parseOutcomeEvent(raw);
		const recordOutcome = deps.decisionModel?.recordOutcome;
		if (!parsed || !recordOutcome) return;
		const { question, traceId, outcome } = parsed;
		const inflight = pendingCaptures.get(`${question}:${traceId}`);
		void Promise.resolve(inflight)
			.catch(() => undefined)
			.then(() => recordOutcome(question, traceId, outcome))
			.catch(() => undefined);
	});
}

function onCandidatesChannel(
	bus: EventBus,
	cwd: string,
	deps: HarnessDecisionBridgeDeps,
	timeoutMs: number,
): () => void {
	return bus.on(RECALL_CANDIDATES_CHANNEL, (raw) => {
		if (!isObj(raw) || raw.v !== 1 || typeof raw.add !== "function" || !deps.knowledge) return;
		const req = raw as unknown as RecallCandidatesRequest;
		const knowledge = deps.knowledge;
		const work = withTimeout(async (isExpired) => {
			const binding = await knowledge.query("binding", {}, cwd);
			if (isExpired()) return;
			const bound = hasBoundVault(binding);
			req.setHasVault?.(bound);
			const query = typeof req.query === "string" ? req.query.trim() : "";
			if (!bound || !req.needVault || !query) return;
			const rawLimit =
				typeof req.limit === "number" && Number.isFinite(req.limit) ? req.limit : MAX_VAULT_CANDIDATES;
			const limit = Math.min(MAX_VAULT_CANDIDATES, Math.max(1, Math.floor(rawLimit)));
			const revision = extractBindingRevision(binding);
			const found = await knowledge.query(
				"search",
				{ query, limit, ...(revision !== undefined ? { revision } : {}) },
				cwd,
			);
			if (isExpired()) return;
			const items = normalizeVaultCandidates(found, limit);
			if (items.length > 0) req.add(items);
		}, timeoutMs);
		if (typeof req.waitUntil === "function") req.waitUntil(work);
		else void work;
	});
}

function onProposalChannel(
	bus: EventBus,
	sessionId: string,
	cwd: string,
	deps: HarnessDecisionBridgeDeps,
): () => void {
	return bus.on(MEMORY_PROPOSAL_CHANNEL, (raw) => {
		const traceId = isObj(raw) && raw.v === 1 ? trimStr(raw.traceId) : undefined;
		if (!isObj(raw) || !traceId) return;
		const { worthMemory, worthVault } = raw;
		if (
			typeof worthMemory !== "boolean" ||
			typeof worthVault !== "boolean" ||
			(!worthMemory && !worthVault)
		) {
			return;
		}
		const suggestedTitle = trimStr(raw.suggestedTitle)?.slice(0, 160);
		const suggestedContent = trimStr(raw.suggestedContent)?.slice(0, 800);
		deps.onMemoryProposal?.({
			sessionId,
			cwd,
			traceId,
			worthMemory,
			worthVault,
			createdAt: Date.now(),
			...(suggestedTitle ? { suggestedTitle } : {}),
			...(suggestedContent ? { suggestedContent } : {}),
		});
		deps.notifyProposal?.(formatProposalNotice(traceId, worthMemory, worthVault));
	});
}

/** Attaches host listeners for decision-corpus, recall-outcome, recall-candidates, and memory-proposal channels. */
export function attachHarnessDecisionBridge(
	bus: EventBus,
	sessionId: string,
	cwd: string,
	deps: HarnessDecisionBridgeDeps,
): () => void {
	const timeoutMs = deps.vaultTimeoutMs ?? DEFAULT_VAULT_TIMEOUT_MS;
	const pendingCaptures = new Map<string, Promise<unknown>>();
	const offs = [
		onCorpusChannel(bus, deps, pendingCaptures),
		onOutcomeChannel(bus, deps, pendingCaptures),
		onCandidatesChannel(bus, cwd, deps, timeoutMs),
		onProposalChannel(bus, sessionId, cwd, deps),
	];
	return () => {
		for (const off of offs) off();
		pendingCaptures.clear();
	};
}
