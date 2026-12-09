import {
	DECISION_CORPUS_CHANNEL,
	MEMORY_PROPOSAL_CHANNEL,
	RECALL_CANDIDATES_CHANNEL,
	RECALL_OUTCOME_CHANNEL,
	type RecallCandidatesRequest,
} from "@gyoungwe/drone-harness";
import type { DecisionPoint } from "../decisions/decision-point";
import type { EventBus } from "../session-engine/sdk";
import {
	extractBindingRevision,
	formatProposalNotice,
	hasBoundVault,
	isObj,
	MAX_VAULT_CANDIDATES,
	normalizeVaultCandidates,
	parseCorpusEvent,
	parseOutcomeEvent,
	trimStr,
} from "./harness-decision-parser";
import type { KnowledgeReader } from "./knowledge-reader";

const DEFAULT_VAULT_TIMEOUT_MS = 1_500;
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
		const suggestedContent = trimStr(raw.suggestedContent)?.slice(0, 2_000);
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
