import type {
	DecisionFallbackReason,
	DecisionModelConnectionResult,
	DecisionModelSettings,
	DecisionModelSettingsInput,
} from "@drone/shared";
import { askDecisionModel, type ModelOutcome } from "./client";
import { decisionEgress, egressFingerprint } from "./egress";
import {
	DECISION_QUESTIONS,
	type DecisionDefaults,
	type DecisionQuestionId,
	type DecisionValue,
} from "./questions";
import { createDecisionStore, type DecisionRecord, type DecisionStore } from "./store";

export interface DecisionRequest {
	readonly question: DecisionQuestionId;
	/** Candidate fields; only those the question declares are sent (see egress.ts). */
	readonly input: Readonly<Record<string, unknown>>;
	/** Values the fallback may use; never sent. */
	readonly defaults?: DecisionDefaults;
}

/** A model answer carries its confidence; a fallback answer is a rule and has none. */
export interface DecisionAnswer {
	readonly value: DecisionValue;
	readonly confidence: number | null;
}

export interface Decision {
	readonly question: DecisionQuestionId;
	readonly source: "model" | "fallback";
	readonly reason?: DecisionFallbackReason;
	readonly verdicts: Readonly<Record<string, DecisionAnswer>>;
}

export interface DecisionModelServicePort {
	getSettings(): Promise<DecisionModelSettings>;
	saveSettings(input: DecisionModelSettingsInput): Promise<DecisionModelSettings>;
	setApiKey(key: string): Promise<DecisionModelSettings>;
	clearApiKey(): Promise<DecisionModelSettings>;
	testConnection(): Promise<DecisionModelConnectionResult>;
}

export interface DecisionPoint extends DecisionModelServicePort {
	decide(request: DecisionRequest): Promise<Decision>;
}

export interface DecisionPointDeps {
	readonly agentDir: () => string;
	/** Injected in tests to keep every request on the loopback interface. */
	readonly fetch?: typeof fetch;
	readonly now?: () => number;
}

/** After this many slow or failed requests in a row, the service is skipped for a while (same fallback, no wait). */
const BREAKER_FAILURES = 3;
const BREAKER_PAUSE_MS = 30_000;
const TRANSPORT_FAILURES: ReadonlySet<string> = new Set(["network", "timeout", "http-error"]);

type Breaker = ReturnType<typeof createBreaker>;

function createBreaker(now: () => number) {
	const state = { failures: 0, until: 0, last: undefined as ModelOutcome | undefined };
	return {
		/** The outcome to reuse while paused, or undefined to call the service. */
		paused: () => (state.failures >= BREAKER_FAILURES && now() < state.until ? state.last : undefined),
		record(outcome: ModelOutcome) {
			if (outcome.ok || !TRANSPORT_FAILURES.has(outcome.reason)) {
				state.failures = 0;
				return;
			}
			state.failures += 1;
			state.last = { ok: false, reason: outcome.reason };
			if (state.failures >= BREAKER_FAILURES) state.until = now() + BREAKER_PAUSE_MS;
		},
	};
}

function fallbackDecision(request: DecisionRequest, reason: DecisionFallbackReason): Decision {
	const values = DECISION_QUESTIONS[request.question].fallback(request.defaults ?? {});
	const verdicts = Object.fromEntries(
		Object.entries(values).map(([id, value]) => [id, { value, confidence: null }]),
	);
	return { question: request.question, source: "fallback", reason, verdicts };
}

function modelDecision(request: DecisionRequest, outcome: ModelOutcome): Decision {
	if (!outcome.ok) return fallbackDecision(request, outcome.reason);
	const threshold = DECISION_QUESTIONS[request.question].threshold;
	if (Object.values(outcome.verdicts).some((verdict) => verdict.confidence < threshold))
		return fallbackDecision(request, "low-confidence");
	return { question: request.question, source: "model", verdicts: outcome.verdicts };
}

function compactVerdicts(decision: Decision): DecisionRecord["verdicts"] {
	return Object.fromEntries(
		Object.entries(decision.verdicts).map(([id, v]) => [id, [v.value, v.confidence] as const]),
	);
}

/** Judge one request: egress, model call or fallback, then one trail record. `force` ignores the off switch. */
async function judge(
	deps: DecisionPointDeps,
	store: DecisionStore,
	breaker: Breaker,
	request: DecisionRequest,
	force: boolean,
): Promise<{ decision: Decision; latencyMs: number }> {
	const settings = await store.readSettings();
	if (!settings.enabled && !force) return { decision: fallbackDecision(request, "disabled"), latencyMs: 0 };
	const now = deps.now ?? Date.now;
	const egress = decisionEgress(request.question, request.input);
	const started = now();
	const apiKey = await store.readKey(settings.baseUrl);
	const paused = force ? undefined : breaker.paused();
	const outcome: ModelOutcome | undefined = apiKey
		? (paused ??
			(await askDecisionModel(
				{ ...settings, apiKey, fetch: deps.fetch },
				DECISION_QUESTIONS[request.question],
				egress.context,
			)))
		: undefined;
	if (outcome && outcome !== paused) breaker.record(outcome);
	const decision = outcome ? modelDecision(request, outcome) : fallbackDecision(request, "no-key");
	const latencyMs = Math.max(0, Math.round(now() - started));
	await store.append({
		t: new Date(started).toISOString(),
		question: request.question,
		source: decision.source,
		...(decision.reason ? { reason: decision.reason } : {}),
		...(outcome && !outcome.ok && outcome.status !== undefined ? { status: outcome.status } : {}),
		verdicts: compactVerdicts(decision),
		latencyMs,
		...(outcome?.usage ? { usage: outcome.usage } : {}),
		sent: egressFingerprint(egress.context),
		dropped: egress.dropped.length,
		truncated: egress.truncated.length,
		scrubbed: egress.scrubbed,
	});
	return { decision, latencyMs };
}

/**
 * The host's decision point. Off, keyless or failing, it answers with the question's deterministic
 * fallback and says why; it never throws for a model failure. Judgments made while enabled are recorded.
 */
export function createDecisionPoint(deps: DecisionPointDeps): DecisionPoint {
	const store = createDecisionStore(deps.agentDir);
	const breaker = createBreaker(deps.now ?? Date.now);
	const view = async (): Promise<DecisionModelSettings> => {
		const settings = await store.readSettings();
		return { ...settings, apiKeySet: (await store.readKey(settings.baseUrl)) !== undefined };
	};
	return {
		decide: async (request) => (await judge(deps, store, breaker, request, false)).decision,
		getSettings: view,
		saveSettings: async (input) => {
			await store.writeSettings(input);
			return view();
		},
		setApiKey: async (key) => {
			const trimmed = key.trim();
			if (!trimmed) throw new Error("Decision model API key cannot be empty");
			// Bound to the current address; changing the address later needs the key entered again.
			await store.writeKey(trimmed, (await store.readSettings()).baseUrl);
			return view();
		},
		clearApiKey: async () => {
			await store.clearKey();
			return view();
		},
		// A fixed harmless question, sent even while the feature is off so the user can test before enabling.
		testConnection: async () => {
			const probe = { question: "tool-risk.v1", input: { toolName: "bash", command: "ls" } } as const;
			const { decision, latencyMs } = await judge(deps, store, breaker, probe, true);
			const ok = decision.source === "model" || decision.reason === "low-confidence";
			return { ok, latencyMs, ...(ok ? {} : { reason: decision.reason }) };
		},
	};
}
