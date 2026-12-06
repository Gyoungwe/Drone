import {
	type DecisionFallbackReason,
	type DecisionModelConnectionResult,
	type DecisionModelSettings,
	type DecisionModelSettingsInput,
	SAFE_JEV_MODEL_RE,
} from "@drone/shared";
import { askDecisionModel, type ModelOutcome, probeDecisionModel } from "./client";
import { decisionEgress, egressFingerprint } from "./egress";
import {
	DECISION_QUESTIONS,
	type DecisionDefaults,
	type DecisionQuestionId,
	type DecisionValue,
} from "./questions";
import {
	createDecisionStore,
	type DecisionRecord,
	type DecisionStore,
	JEV_DECISION_TIMEOUT_MS,
	JEV_MODEL_ALIAS,
	JEV_OFFICIAL_BASE_URL,
	JEV_PROBE_TIMEOUT_MS,
} from "./store";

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
	/** Injected in tests/calibration only; never exposed to IPC. */
	readonly baseUrl?: string;
	readonly timeoutMs?: number;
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

function resolveBaseUrl(deps: DecisionPointDeps): string {
	return deps.baseUrl ?? JEV_OFFICIAL_BASE_URL;
}

function buildEndpoint(
	deps: DecisionPointDeps,
	apiKey: string,
	model = JEV_MODEL_ALIAS,
	defaultTimeoutMs = JEV_DECISION_TIMEOUT_MS,
) {
	return {
		baseUrl: resolveBaseUrl(deps),
		model,
		apiKey,
		timeoutMs: deps.timeoutMs ?? defaultTimeoutMs,
		fetch: deps.fetch,
	};
}

type KeyEpoch = { value: number };

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || a.length !== b.length) return false;
	return a.every((v, i) => v === b[i]);
}

async function cacheProbeState(
	store: DecisionStore,
	baseUrl: string,
	patch: { readonly resolvedModel?: string; readonly availableModels?: readonly string[] },
	expectedEpoch: number,
	keyEpoch: KeyEpoch,
): Promise<void> {
	const hasModels = patch.availableModels && patch.availableModels.length > 0;
	if (!patch.resolvedModel && !hasModels) return;
	if (keyEpoch.value !== expectedEpoch) return;
	if ((await store.readKey(baseUrl)) === undefined) return;
	if (keyEpoch.value !== expectedEpoch) return;
	await store.updateSettings((current) => {
		const nextResolved = patch.resolvedModel ?? current.resolvedModel;
		const nextAvailable = hasModels ? patch.availableModels : current.availableModels;
		if (current.resolvedModel === nextResolved && sameStringList(current.availableModels, nextAvailable)) {
			return current;
		}
		return {
			enabled: current.enabled,
			points: current.points,
			...(current.selectedModel ? { selectedModel: current.selectedModel } : {}),
			...(nextResolved ? { resolvedModel: nextResolved } : {}),
			...(nextAvailable?.length ? { availableModels: nextAvailable } : {}),
		};
	});
}

/** Judge one request: egress, model call or fallback, then one trail record. `force` ignores the off switch. */
async function judge(
	deps: DecisionPointDeps,
	store: DecisionStore,
	breaker: Breaker,
	keyEpoch: KeyEpoch,
	request: DecisionRequest,
	force: boolean,
): Promise<{ decision: Decision; latencyMs: number; resolvedModel?: string }> {
	const settings = await store.readSettings();
	if (!settings.enabled && !force) return { decision: fallbackDecision(request, "disabled"), latencyMs: 0 };
	if (!force && request.question === "routine-screening.v1" && !settings.points.routineScreening) {
		return { decision: fallbackDecision(request, "disabled"), latencyMs: 0 };
	}
	const now = deps.now ?? Date.now;
	const egress = decisionEgress(request.question, request.input);
	const started = now();
	const baseUrl = resolveBaseUrl(deps);
	const epoch = keyEpoch.value;
	const apiKey = await store.readKey(baseUrl);
	const activeModel = settings.selectedModel ?? JEV_MODEL_ALIAS;
	const paused = force ? undefined : breaker.paused();
	const outcome: ModelOutcome | undefined = apiKey
		? (paused ??
			(await askDecisionModel(
				buildEndpoint(deps, apiKey, activeModel),
				DECISION_QUESTIONS[request.question],
				egress.context,
			)))
		: undefined;
	if (outcome && outcome !== paused) breaker.record(outcome);
	const resolvedModel = outcome?.ok ? outcome.resolvedModel : undefined;
	if (resolvedModel && !settings.selectedModel) {
		await cacheProbeState(store, baseUrl, { resolvedModel }, epoch, keyEpoch);
	}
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
	return { decision, latencyMs, resolvedModel };
}

async function runConnectionTest(
	deps: DecisionPointDeps,
	store: DecisionStore,
	breaker: Breaker,
	keyEpoch: KeyEpoch,
): Promise<DecisionModelConnectionResult> {
	const baseUrl = resolveBaseUrl(deps);
	const epoch = keyEpoch.value;
	const settings = await store.readSettings();
	const apiKey = await store.readKey(baseUrl);
	if (!apiKey) return { ok: false, enabled: settings.enabled, latencyMs: 0, reason: "no-key" };
	const now = deps.now ?? Date.now;
	const started = now();
	const activeModel = settings.selectedModel ?? JEV_MODEL_ALIAS;
	const probe = await probeDecisionModel(buildEndpoint(deps, apiKey, activeModel, JEV_PROBE_TIMEOUT_MS));
	if (probe.ok) {
		await cacheProbeState(
			store,
			baseUrl,
			{ resolvedModel: probe.resolvedModel, availableModels: probe.availableModels },
			epoch,
			keyEpoch,
		);
		const latest = await store.readSettings();
		const sameEpoch = keyEpoch.value === epoch;
		const model = sameEpoch
			? (latest.selectedModel ?? probe.resolvedModel ?? latest.resolvedModel)
			: undefined;
		const availableModels = sameEpoch && probe.availableModels.length > 0 ? probe.availableModels : undefined;
		return {
			ok: true,
			enabled: latest.enabled,
			latencyMs: Math.max(0, Math.round(now() - started)),
			...(model ? { model } : {}),
			...(availableModels ? { availableModels } : {}),
		};
	}
	if (!probe.unsupported) {
		const latest = await store.readSettings();
		return {
			ok: false,
			enabled: latest.enabled,
			latencyMs: Math.max(0, Math.round(now() - started)),
			reason: probe.reason,
		};
	}
	const fallbackProbe = { question: "tool-risk.v1", input: { toolName: "bash", command: "ls" } } as const;
	const { decision, latencyMs, resolvedModel } = await judge(
		deps,
		store,
		breaker,
		keyEpoch,
		fallbackProbe,
		true,
	);
	const latest = await store.readSettings();
	const ok = decision.source === "model" || decision.reason === "low-confidence";
	const model =
		keyEpoch.value === epoch ? (latest.selectedModel ?? resolvedModel ?? latest.resolvedModel) : undefined;
	return {
		ok,
		enabled: latest.enabled,
		latencyMs,
		...(ok && model ? { model } : {}),
		...(ok ? {} : { reason: decision.reason }),
	};
}

/**
 * The host's decision point. Off, keyless or failing, it answers with the question's deterministic
 * fallback and says why; it never throws for a model failure. Judgments made while enabled are recorded.
 */
export function createDecisionPoint(deps: DecisionPointDeps): DecisionPoint {
	const store = createDecisionStore(deps.agentDir);
	const breaker = createBreaker(deps.now ?? Date.now);
	const keyEpoch: KeyEpoch = { value: 0 };
	const baseUrl = resolveBaseUrl(deps);
	const view = async (): Promise<DecisionModelSettings> => {
		const settings = await store.readSettings();
		return {
			enabled: settings.enabled,
			points: settings.points,
			apiKeySet: (await store.readKey(baseUrl)) !== undefined,
			...(settings.resolvedModel ? { resolvedModel: settings.resolvedModel } : {}),
			...(settings.selectedModel ? { selectedModel: settings.selectedModel } : {}),
			...(settings.availableModels?.length ? { availableModels: [...settings.availableModels] } : {}),
		};
	};
	return {
		decide: async (request) => (await judge(deps, store, breaker, keyEpoch, request, false)).decision,
		getSettings: view,
		saveSettings: async (input) => {
			if (input.selectedModel !== undefined && !SAFE_JEV_MODEL_RE.test(input.selectedModel.trim())) {
				throw new Error("Invalid Jev decision model identifier");
			}
			await store.updateSettings((current) => {
				const nextSelected =
					input.selectedModel === undefined
						? current.selectedModel
						: input.selectedModel.trim().toLowerCase() === JEV_MODEL_ALIAS
							? undefined
							: input.selectedModel.trim();
				return {
					enabled: input.enabled,
					points: input.points ?? current.points,
					...(current.resolvedModel ? { resolvedModel: current.resolvedModel } : {}),
					...(nextSelected ? { selectedModel: nextSelected } : {}),
					...(current.availableModels?.length ? { availableModels: current.availableModels } : {}),
				};
			});
			return view();
		},
		setApiKey: async (key) => {
			const trimmed = key.trim();
			if (!trimmed) throw new Error("Decision model API key cannot be empty");
			keyEpoch.value += 1;
			await store.writeKey(trimmed, baseUrl);
			await store.updateSettings((current) => ({
				enabled: current.enabled,
				points: current.points,
				...(current.selectedModel ? { selectedModel: current.selectedModel } : {}),
			}));
			return view();
		},
		clearApiKey: async () => {
			keyEpoch.value += 1;
			await store.clearKey();
			await store.updateSettings((current) => ({
				enabled: current.enabled,
				points: current.points,
				...(current.selectedModel ? { selectedModel: current.selectedModel } : {}),
			}));
			return view();
		},
		// Runs even while disabled so the user can verify key validity and resolved model before enabling.
		testConnection: () => runConnectionTest(deps, store, breaker, keyEpoch),
	};
}
