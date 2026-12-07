import { randomUUID } from "node:crypto";
import {
	type DecisionCorpusClearResult,
	type DecisionCorpusExportMode,
	type DecisionCorpusExportResult,
	type DecisionCorpusStats,
	type DecisionFallbackReason,
	type DecisionModelConnectionResult,
	type DecisionModelSettings,
	type DecisionModelSettingsInput,
	SAFE_JEV_MODEL_RE,
} from "@drone/shared";
import { askDecisionModel, type ModelOutcome, probeDecisionModel } from "./client";
import { type CorpusOutcome, createDecisionCorpusStore, type DecisionCorpusStore } from "./corpus-store";
import { decisionEgress, egressFingerprint } from "./egress";
import {
	DECISION_QUESTIONS,
	type DecisionDefaults,
	type DecisionQuestionId,
	type DecisionValue,
} from "./questions";
import { isDecisionQuestionEnabled } from "./recall-points";
import {
	cacheProbeState,
	createDecisionStore,
	type DecisionRecord,
	type DecisionStore,
	JEV_DECISION_TIMEOUT_MS,
	JEV_MODEL_ALIAS,
	JEV_OFFICIAL_BASE_URL,
	JEV_PROBE_TIMEOUT_MS,
	type KeyEpoch,
} from "./store";
import {
	captureCorpusAndScheduleTeacher,
	type ExternalDecisionRecord,
	recordBehaviorOutcome,
	recordExternalCorpusEntry,
	type TeacherModelRunner,
} from "./teacher-judge";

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
	readonly traceId?: string;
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
	getCorpusStats(): Promise<DecisionCorpusStats>;
	exportCorpus(mode: DecisionCorpusExportMode, destPath: string): Promise<DecisionCorpusExportResult>;
	clearCorpus(): Promise<DecisionCorpusClearResult>;
}

export interface DecisionPoint extends DecisionModelServicePort {
	decide(request: DecisionRequest): Promise<Decision>;
	recordExternalDecision(record: ExternalDecisionRecord): Promise<boolean>;
	recordOutcome(
		question: DecisionQuestionId,
		traceId: string,
		outcome: Omit<CorpusOutcome, "licenseTier">,
	): Promise<boolean>;
}

export interface DecisionPointDeps {
	readonly agentDir: () => string;
	/** Injected in tests/calibration only; never exposed to IPC. */
	readonly baseUrl?: string;
	readonly timeoutMs?: number;
	/** Injected in tests to keep every request on the loopback interface. */
	readonly fetch?: typeof fetch;
	readonly now?: () => number;
	/** Optional async teacher model runner (reuses active/default main model, never blocks hot path). */
	readonly teacherRunner?: TeacherModelRunner;
	/** Injectable RNG for deterministic 10% shadow sampling in tests. */
	readonly teacherRng?: () => number;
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

/** Judge one request: egress, model call or fallback, then one trail record. `force` ignores the off switch. */
async function judge(
	deps: DecisionPointDeps,
	store: DecisionStore,
	corpus: DecisionCorpusStore,
	breaker: Breaker,
	keyEpoch: KeyEpoch,
	request: DecisionRequest,
	force: boolean,
): Promise<{ decision: Decision; latencyMs: number; resolvedModel?: string }> {
	const settings = await store.readSettings();
	if ((!settings.enabled || !isDecisionQuestionEnabled(settings.points, request.question)) && !force) {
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
	const traceId = randomUUID();
	const decision: Decision = {
		...(outcome ? modelDecision(request, outcome) : fallbackDecision(request, "no-key")),
		traceId,
	};
	const latencyMs = Math.max(0, Math.round(now() - started));
	const startedIso = new Date(started).toISOString();
	const verdicts = compactVerdicts(decision);
	await store.append({
		t: startedIso,
		question: request.question,
		source: decision.source,
		...(decision.reason ? { reason: decision.reason } : {}),
		...(outcome && !outcome.ok && outcome.status !== undefined ? { status: outcome.status } : {}),
		verdicts,
		latencyMs,
		...(outcome?.usage ? { usage: outcome.usage } : {}),
		sent: egressFingerprint(egress.context),
		dropped: egress.dropped.length,
		truncated: egress.truncated.length,
		scrubbed: egress.scrubbed,
	});
	if (settings.corpusCaptureEnabled && !force) {
		const confs = outcome?.ok ? Object.values(outcome.verdicts).map((v) => v.confidence) : [];
		await captureCorpusAndScheduleTeacher({
			store: corpus,
			traceId,
			startedIso,
			question: request.question,
			input: request.input,
			decision,
			modelLabel: resolvedModel ?? activeModel,
			verdicts,
			rawMinConfidence: confs.length > 0 ? Math.min(...confs) : undefined,
			teacherRunner: deps.teacherRunner,
			teacherRng: deps.teacherRng,
		});
	}
	return { decision, latencyMs, resolvedModel };
}

async function runConnectionTest(
	deps: DecisionPointDeps,
	store: DecisionStore,
	corpus: DecisionCorpusStore,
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
		corpus,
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

async function readDecisionView(store: DecisionStore, baseUrl: string): Promise<DecisionModelSettings> {
	const settings = await store.readSettings();
	return {
		enabled: settings.enabled,
		points: settings.points,
		apiKeySet: (await store.readKey(baseUrl)) !== undefined,
		corpusCaptureEnabled: settings.corpusCaptureEnabled,
		...(settings.resolvedModel ? { resolvedModel: settings.resolvedModel } : {}),
		...(settings.selectedModel ? { selectedModel: settings.selectedModel } : {}),
		...(settings.availableModels?.length ? { availableModels: [...settings.availableModels] } : {}),
	};
}

async function applySettingsSave(store: DecisionStore, input: DecisionModelSettingsInput): Promise<void> {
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
			corpusCaptureEnabled: input.corpusCaptureEnabled ?? current.corpusCaptureEnabled,
			...(current.resolvedModel ? { resolvedModel: current.resolvedModel } : {}),
			...(nextSelected ? { selectedModel: nextSelected } : {}),
			...(current.availableModels?.length ? { availableModels: current.availableModels } : {}),
		};
	});
}

/**
 * The host's decision point. Off, keyless or failing, it answers with the question's deterministic
 * fallback and says why; it never throws for a model failure. Judgments made while enabled are recorded.
 */
export function createDecisionPoint(deps: DecisionPointDeps): DecisionPoint {
	const store = createDecisionStore(deps.agentDir);
	const corpus = createDecisionCorpusStore(deps.agentDir);
	const breaker = createBreaker(deps.now ?? Date.now);
	const keyEpoch: KeyEpoch = { value: 0 };
	const baseUrl = resolveBaseUrl(deps);
	const view = () => readDecisionView(store, baseUrl);
	const resetProbeCache = () =>
		store.updateSettings((current) => ({
			enabled: current.enabled,
			points: current.points,
			corpusCaptureEnabled: current.corpusCaptureEnabled,
			...(current.selectedModel ? { selectedModel: current.selectedModel } : {}),
		}));
	return {
		decide: async (request) => (await judge(deps, store, corpus, breaker, keyEpoch, request, false)).decision,
		recordExternalDecision: (record) =>
			recordExternalCorpusEntry({
				store,
				corpus,
				record,
				now: deps.now,
				teacherRunner: deps.teacherRunner,
				teacherRng: deps.teacherRng,
			}),
		recordOutcome: (question, traceId, outcome) => recordBehaviorOutcome(corpus, question, traceId, outcome),
		getCorpusStats: () => corpus.getStats(),
		exportCorpus: (mode, destPath) => corpus.exportToFile(mode, destPath),
		clearCorpus: () => corpus.clear(),
		getSettings: view,
		saveSettings: async (input) => {
			await applySettingsSave(store, input);
			return view();
		},
		setApiKey: async (key) => {
			const trimmed = key.trim();
			if (!trimmed) throw new Error("Decision model API key cannot be empty");
			keyEpoch.value += 1;
			await store.writeKey(trimmed, baseUrl);
			await resetProbeCache();
			return view();
		},
		clearApiKey: async () => {
			keyEpoch.value += 1;
			await store.clearKey();
			await resetProbeCache();
			return view();
		},
		testConnection: () => runConnectionTest(deps, store, corpus, breaker, keyEpoch),
	};
}
