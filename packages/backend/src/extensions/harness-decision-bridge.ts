import type { DecisionFallbackReason } from "@drone/shared";
import {
	DECISION_CORPUS_CHANNEL,
	type DecisionCorpusEvent,
	MEMORY_PROPOSAL_CHANNEL,
	type MemoryProposalEvent,
	RECALL_CANDIDATES_CHANNEL,
	RECALL_OUTCOME_CHANNEL,
	type RecallCandidateItem,
	type RecallCandidatesRequest,
	type RecallOutcomeEvent,
} from "@gyoungwe/drone-harness";
import { doubleScrubText } from "../decisions/corpus-store";
import type { DecisionPoint } from "../decisions/decision-point";
import { type DecisionQuestionId, isDecisionQuestionId } from "../decisions/questions";
import type { EventBus } from "../session-engine/sdk";
import type { KnowledgeReader } from "./knowledge-reader";

const DEFAULT_VAULT_TIMEOUT_MS = 1_500;
const MAX_VAULT_CANDIDATES = 12;
const MAX_SNIPPET_CHARS = 200;
const MAX_PENDING_PROPOSALS = 50;

export interface PendingMemoryProposal {
	readonly sessionId: string;
	readonly cwd: string;
	readonly traceId: string;
	readonly worthMemory: boolean;
	readonly worthVault: boolean;
	readonly createdAt: number;
}

export interface HarnessDecisionBridgeDeps {
	readonly decisionModel?: Partial<Pick<DecisionPoint, "recordExternalDecision" | "recordOutcome">>;
	readonly knowledge?: Pick<KnowledgeReader, "query">;
	readonly onMemoryProposal?: (proposal: PendingMemoryProposal) => void;
	readonly notifyProposal?: (message: string) => void;
	readonly vaultTimeoutMs?: number;
}

const VALID_ACTIONS = new Set(["accepted", "edited", "rejected", "overridden", "ignored", "dismissed"]);

function isObj(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => resolve(undefined), ms);
	});
	return Promise.race([promise.catch(() => undefined), deadline]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

function hasBoundVault(binding: unknown): boolean {
	if (!isObj(binding)) return false;
	if (binding.state === "bound" || binding.bound === true) return true;
	for (const key of ["vault", "vaultRoot", "root", "dir", "vaultId", "path"]) {
		const val = binding[key];
		if (typeof val === "string" && val.trim().length > 0) return true;
	}
	return isObj(binding.binding) && hasBoundVault(binding.binding);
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
	const hits = extractRawHits(raw);
	const out: RecallCandidateItem[] = [];
	const cap = Math.min(MAX_VAULT_CANDIDATES, Math.max(1, limit));
	for (const hit of hits) {
		if (out.length >= cap) break;
		if (!isObj(hit)) continue;
		const path = typeof hit.path === "string" && hit.path.trim() ? hit.path.trim() : undefined;
		const title = typeof hit.title === "string" && hit.title.trim() ? hit.title.trim() : undefined;
		const id = (typeof hit.id === "string" && hit.id.trim()) || path || title;
		if (!id) continue;
		const rawSnippet =
			(typeof hit.snippet === "string" && hit.snippet) ||
			(typeof hit.excerpt === "string" && hit.excerpt) ||
			(typeof hit.summary === "string" && hit.summary) ||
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

function parseCorpusEvent(raw: unknown): DecisionCorpusEvent | undefined {
	if (!isObj(raw) || raw.v !== 1) return undefined;
	if (typeof raw.traceId !== "string" || !raw.traceId.trim()) return undefined;
	if (typeof raw.question !== "string" || !isDecisionQuestionId(raw.question)) return undefined;
	if (!isObj(raw.input) || !isObj(raw.jev) || !isObj(raw.jev.verdicts)) return undefined;
	if (raw.jev.source !== "model" && raw.jev.source !== "fallback") return undefined;
	return raw as unknown as DecisionCorpusEvent;
}

function parseOutcomeEvent(
	raw: unknown,
): { question: DecisionQuestionId; event: RecallOutcomeEvent } | undefined {
	if (!isObj(raw) || raw.v !== 1) return undefined;
	if (typeof raw.traceId !== "string" || !raw.traceId.trim()) return undefined;
	if (typeof raw.question !== "string" || !isDecisionQuestionId(raw.question)) return undefined;
	return { question: raw.question, event: raw as unknown as RecallOutcomeEvent };
}

function formatProposalNotice(proposal: MemoryProposalEvent): string {
	const targets: string[] = [];
	if (proposal.worthMemory) targets.push("MEMORY.md");
	if (proposal.worthVault) targets.push("知识库候选卡片");
	return `本轮对话产生可沉淀建议（${targets.join(" / ")}，提案 ID: ${proposal.traceId.slice(0, 8)}），需您确认后才会写入。`;
}

/**
 * Bounded in-memory queue for pending memory/vault write proposals emitted by the harness.
 * Never mutates Vault or MEMORY.md directly; records user accept/edit/reject decisions into corpus.
 */
export class MemoryProposalQueue {
	private readonly items: PendingMemoryProposal[] = [];

	add(proposal: PendingMemoryProposal): void {
		const idx = this.items.findIndex((p) => p.traceId === proposal.traceId);
		if (idx >= 0) this.items.splice(idx, 1);
		this.items.push(proposal);
		if (this.items.length > MAX_PENDING_PROPOSALS) {
			this.items.splice(0, this.items.length - MAX_PENDING_PROPOSALS);
		}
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
		const evt = parseCorpusEvent(raw);
		if (!evt || !deps.decisionModel?.recordExternalDecision) return;
		const key = `${evt.question}:${evt.traceId}`;
		const task = deps.decisionModel
			.recordExternalDecision({
				traceId: evt.traceId,
				question: evt.question,
				input: evt.input,
				jev: {
					model: evt.jev.model,
					source: evt.jev.source,
					...(evt.jev.reason ? { reason: evt.jev.reason as DecisionFallbackReason } : {}),
					verdicts: evt.jev.verdicts,
				},
				...(evt.rawMinConfidence !== undefined ? { rawMinConfidence: evt.rawMinConfidence } : {}),
			})
			.catch(() => undefined)
			.finally(() => {
				if (pendingCaptures.get(key) === task) pendingCaptures.delete(key);
			});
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
		if (!parsed || !deps.decisionModel?.recordOutcome) return;
		const { event, question } = parsed;
		const userAction =
			typeof event.userAction === "string" && VALID_ACTIONS.has(event.userAction)
				? event.userAction
				: undefined;
		const key = `${question}:${event.traceId}`;
		const inflight = pendingCaptures.get(key);
		const recordOutcome = deps.decisionModel.recordOutcome;
		void Promise.resolve(inflight)
			.catch(() => undefined)
			.then(() =>
				recordOutcome(question, event.traceId, {
					...(event.calledKnowledgeSearch !== undefined
						? { calledKnowledgeSearch: event.calledKnowledgeSearch }
						: {}),
					...(event.calledHarnessRecall !== undefined
						? { calledHarnessRecall: event.calledHarnessRecall }
						: {}),
					...(event.calledTemporalRecall !== undefined
						? { calledTemporalRecall: event.calledTemporalRecall }
						: {}),
					...(event.citedCandidates ? { citedCandidates: event.citedCandidates } : {}),
					...(event.candidateSlots ? { candidateSlots: event.candidateSlots } : {}),
					...(userAction !== undefined ? { userAction } : {}),
					...(typeof event.targetRoute === "string" ? { targetRoute: event.targetRoute } : {}),
				}),
			)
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
		const work = withTimeout(
			(async () => {
				const binding = await knowledge.query("binding", {}, cwd);
				const bound = hasBoundVault(binding);
				req.setHasVault?.(bound);
				if (!bound || !req.needVault || !req.query.trim()) return;
				const limit = Math.min(MAX_VAULT_CANDIDATES, Math.max(1, req.limit || MAX_VAULT_CANDIDATES));
				const found = await knowledge.query("search", { query: req.query, limit }, cwd);
				const items = normalizeVaultCandidates(found, limit);
				if (items.length > 0) req.add(items);
			})(),
			timeoutMs,
		);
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
		if (!isObj(raw) || raw.v !== 1 || typeof raw.traceId !== "string") return;
		if (typeof raw.worthMemory !== "boolean" || typeof raw.worthVault !== "boolean") return;
		const proposal: PendingMemoryProposal = {
			sessionId,
			cwd,
			traceId: raw.traceId,
			worthMemory: raw.worthMemory,
			worthVault: raw.worthVault,
			createdAt: Date.now(),
		};
		deps.onMemoryProposal?.(proposal);
		deps.notifyProposal?.(formatProposalNotice(raw as unknown as MemoryProposalEvent));
	});
}

/**
 * Attaches host-side listeners for the 4 versioned harness decision/recall channels on one session's bus:
 * - `DECISION_CORPUS_CHANNEL` -> DecisionPoint.recordExternalDecision
 * - `RECALL_OUTCOME_CHANNEL` -> DecisionPoint.recordOutcome
 * - `RECALL_CANDIDATES_CHANNEL` -> bounded read-only Vault coarse recall via KnowledgeReader
 * - `MEMORY_PROPOSAL_CHANNEL` -> non-mutating proposal queue & notification
 */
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
	};
}
