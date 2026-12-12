import {
	DECISION_CORPUS_CHANNEL,
	RECALL_OUTCOME_CHANNEL,
	type RecallCandidatesRequest,
	VAULT_CANDIDATES_CHANNEL,
} from "@gyoungwe/drone-harness/extension";
import type { DecisionPoint } from "../decisions/decision-point";
import type { EventBus } from "../session-engine/sdk";
import { isObj, parseCorpusEvent, parseOutcomeEvent } from "./harness-decision-parser";
import { collectProjectVaultCandidates } from "./harness-vault-recall";
import type { KnowledgeReader } from "./knowledge-reader";

const DEFAULT_VAULT_TIMEOUT_MS = 1_500;
const MAX_PENDING_CAPTURES = 256;

export interface PendingMemoryProposal {
	readonly sessionId: string;
	readonly cwd: string;
	readonly traceId: string;
	readonly worthMemory: boolean;
	readonly worthVault: boolean;
	readonly createdAt: number;
	readonly resolve?: () => void;
	readonly suggestedTitle?: string;
	readonly suggestedContent?: string;
}

export interface HarnessDecisionBridgeDeps {
	readonly decisionModel?: Partial<Pick<DecisionPoint, "recordExternalDecision" | "recordOutcome">>;
	readonly knowledge?: Pick<KnowledgeReader, "query">;
	readonly projectTrusted?: boolean;
	readonly projectAliases?: (cwd: string, projectTrusted: boolean) => Promise<readonly string[]>;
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
	return bus.on(VAULT_CANDIDATES_CHANNEL, (raw) => {
		if (!isObj(raw) || raw.v !== 1 || typeof raw.add !== "function" || !deps.knowledge) return;
		const req = raw as unknown as RecallCandidatesRequest;
		const knowledge = deps.knowledge;
		const work = withTimeout(
			(isExpired) => collectProjectVaultCandidates(knowledge, cwd, req, deps, isExpired),
			timeoutMs,
		);
		if (typeof req.waitUntil === "function") req.waitUntil(work);
		else void work;
	});
}

export function attachHarnessDecisionBridge(
	bus: EventBus,
	_sessionId: string,
	cwd: string,
	deps: HarnessDecisionBridgeDeps,
): () => void {
	const timeoutMs = deps.vaultTimeoutMs ?? DEFAULT_VAULT_TIMEOUT_MS;
	const pendingCaptures = new Map<string, Promise<unknown>>();
	const offs = [
		onCorpusChannel(bus, deps, pendingCaptures),
		onOutcomeChannel(bus, deps, pendingCaptures),
		onCandidatesChannel(bus, cwd, deps, timeoutMs),
	];
	return () => {
		for (const off of offs) off();
		pendingCaptures.clear();
	};
}
