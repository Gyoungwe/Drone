import {
	type CorpusLicenseTier,
	type CorpusOutcome,
	type CorpusTeacherJudgment,
	type DecisionCorpusStore,
	doubleScrubText,
	TEACHER_RATIONALE_MAX_CHARS,
	type TeacherTrigger,
} from "./corpus-store";
import type { Decision } from "./decision-point";
import { DECISION_QUESTIONS, type DecisionQuestionId, type DecisionValue } from "./questions";

export const GRAY_ZONE_MIN_CONFIDENCE = 0.45;
export const SHADOW_SAMPLE_RATE = 0.1;
export const TEACHER_MAX_TOKENS = 128;

const OPEN_WEIGHTS_PATTERNS: readonly RegExp[] = [
	/^ollama\//i,
	/^local\//i,
	/^lmstudio\//i,
	/^vllm\//i,
	/^llamacpp\//i,
	/\b(?:deepseek|qwen|gemma|llama|mistral|mixtral|phi-[0-9]|yi-[0-9]|glm-[0-9]|internlm|baichuan|command-r|starcoder|codellama|olmo|falcon|rwkv)\b/i,
];

const CLOSED_API_PATTERNS: readonly RegExp[] = [
	/^(?:anthropic|openai|google|gemini|bedrock|azure|vertex|cohere|xai)\//i,
	/\b(?:claude|gpt-[0-9]|o[134]-|gemini|grok)\b/i,
];

/** Classifies training-data compliance tier for a teacher model or user-outcome label. */
export function classifyLicenseTier(
	modelId: string,
	source: "teacher" | "user-outcome" = "teacher",
): CorpusLicenseTier {
	if (source === "user-outcome") return "user-outcome";
	const normalized = modelId.trim();
	if (OPEN_WEIGHTS_PATTERNS.some((re) => re.test(normalized))) return "open-weights";
	if (CLOSED_API_PATTERNS.some((re) => re.test(normalized))) return "closed-api";
	return "closed-api";
}

export interface TeacherTriggerContext {
	readonly decision: Decision;
	/** Raw model confidences before low-confidence fallback (when available). */
	readonly rawMinConfidence?: number;
	readonly rng?: () => number;
}

/**
 * Decides whether a turn should trigger an async teacher judgment:
 * - Gray-zone active learning: `low-confidence` fallback or confidence in `[0.45, threshold)`
 * - High-confidence 10% shadow sampling: `source === "model"` and `rng() < 0.1`
 */
export function selectTeacherTrigger(ctx: TeacherTriggerContext): TeacherTrigger | undefined {
	const threshold = DECISION_QUESTIONS[ctx.decision.question].threshold;
	if (ctx.decision.source === "fallback" && ctx.decision.reason === "low-confidence") {
		return "gray-zone";
	}
	if (
		ctx.rawMinConfidence !== undefined &&
		ctx.rawMinConfidence >= GRAY_ZONE_MIN_CONFIDENCE &&
		ctx.rawMinConfidence < threshold
	) {
		return "gray-zone";
	}
	if (ctx.decision.source === "model") {
		const draw = (ctx.rng ?? Math.random)();
		if (draw >= 0 && draw < SHADOW_SAMPLE_RATE) return "shadow-10pct";
	}
	return undefined;
}

export interface TeacherModelCompletion {
	readonly model: string;
	readonly text: string;
}

/** Callback that reuses the active/default main model for a short structured judgment. */
export type TeacherModelRunner = (params: {
	readonly prompt: string;
	readonly maxTokens: number;
}) => Promise<TeacherModelCompletion | undefined>;

/** Builds a compact, bounded prompt asking the main model for enum JSON + <=40 char rationale. */
export function buildTeacherPrompt(
	question: DecisionQuestionId,
	scrubbedInput: Readonly<Record<string, string | boolean>>,
): string {
	const spec = DECISION_QUESTIONS[question];
	const fields = Object.entries(spec.questions)
		.map(([key, q]) => {
			if (q.type === "bool") return `"${key}": boolean (${q.instructions})`;
			if (q.type === "choice")
				return `"${key}": one of ${JSON.stringify(Object.keys(q.criteria))} (${q.instructions})`;
			return `"${key}": number in [0,1] (${q.instructions})`;
		})
		.join("\n");
	return [
		`Judge decision "${question}". Reply ONLY with compact JSON: {"expected":{...},"rationale":"<=40 chars"}.`,
		`Input: ${JSON.stringify(scrubbedInput)}`,
		`Schema:\n${fields}`,
	].join("\n");
}

function coerceExpectedValue(
	q: (typeof DECISION_QUESTIONS)[DecisionQuestionId]["questions"][string],
	raw: unknown,
): DecisionValue | undefined {
	if (q.type === "bool" && typeof raw === "boolean") return raw;
	if (q.type === "choice" && typeof raw === "string" && Object.hasOwn(q.criteria, raw)) return raw;
	if (q.type === "score" && typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1)
		return raw;
	return undefined;
}

/** Parses and validates the teacher model's compact JSON response. */
export function parseTeacherResponse(
	question: DecisionQuestionId,
	text: string,
): { expected: Record<string, DecisionValue>; rationale: string } | undefined {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.slice(start, end + 1));
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	const rec = parsed as { expected?: unknown; rationale?: unknown };
	if (!rec.expected || typeof rec.expected !== "object") return undefined;
	const rawExpected = rec.expected as Record<string, unknown>;
	const spec = DECISION_QUESTIONS[question];
	const expected: Record<string, DecisionValue> = {};
	for (const [key, q] of Object.entries(spec.questions)) {
		const val = coerceExpectedValue(q, rawExpected[key]);
		if (val !== undefined) expected[key] = val;
	}
	if (Object.keys(expected).length === 0) return undefined;
	const rationale =
		typeof rec.rationale === "string" ? doubleScrubText(rec.rationale, TEACHER_RATIONALE_MAX_CHARS) : "";
	return { expected, rationale };
}

/** Runs teacher judgment asynchronously and patches the corpus record by `traceId`. Never throws. */
export async function runTeacherJudgment(params: {
	readonly store: DecisionCorpusStore;
	readonly runner: TeacherModelRunner;
	readonly question: DecisionQuestionId;
	readonly traceId: string;
	readonly trigger: TeacherTrigger;
	readonly scrubbedInput: Readonly<Record<string, string | boolean>>;
}): Promise<CorpusTeacherJudgment | undefined> {
	try {
		const prompt = buildTeacherPrompt(params.question, params.scrubbedInput);
		const completion = await params.runner({ prompt, maxTokens: TEACHER_MAX_TOKENS });
		if (!completion) return undefined;
		const parsed = parseTeacherResponse(params.question, completion.text);
		if (!parsed) return undefined;
		const judgment: CorpusTeacherJudgment = {
			model: completion.model,
			trigger: params.trigger,
			licenseTier: classifyLicenseTier(completion.model, "teacher"),
			expected: parsed.expected,
			rationale: parsed.rationale,
		};
		await params.store.patchByTraceId(params.question, params.traceId, { teacher: judgment });
		return judgment;
	} catch {
		return undefined;
	}
}

/** Records a 100% free behavior gold label (`licenseTier: "user-outcome"`) into the corpus by `traceId`. */
export async function recordBehaviorOutcome(
	store: DecisionCorpusStore,
	question: DecisionQuestionId,
	traceId: string,
	outcome: Omit<CorpusOutcome, "licenseTier">,
): Promise<boolean> {
	return store.patchByTraceId(question, traceId, {
		outcome: { ...outcome, licenseTier: "user-outcome" },
	});
}

/**
 * Persists a scrubbed corpus entry and schedules async teacher judgment when triggered.
 * Teacher execution is strictly fire-and-forget so it never blocks the decision hot path.
 */
export async function captureCorpusAndScheduleTeacher(params: {
	readonly store: DecisionCorpusStore;
	readonly traceId: string;
	readonly startedIso: string;
	readonly question: DecisionQuestionId;
	readonly input: Readonly<Record<string, unknown>>;
	readonly decision: Decision;
	readonly modelLabel: string;
	readonly verdicts: Readonly<Record<string, readonly [DecisionValue, number | null]>>;
	readonly rawMinConfidence?: number;
	readonly teacherRunner?: TeacherModelRunner;
	readonly teacherRng?: () => number;
}): Promise<void> {
	const cleanEntry = await params.store.append({
		v: 1,
		traceId: params.traceId,
		t: params.startedIso,
		question: params.question,
		input: params.input as Record<string, string | boolean>,
		jev: {
			model: params.modelLabel,
			source: params.decision.source,
			...(params.decision.reason ? { reason: params.decision.reason } : {}),
			verdicts: params.verdicts,
		},
		teacher: null,
		outcome: null,
	});
	if (!params.teacherRunner) return;
	const trigger = selectTeacherTrigger({
		decision: params.decision,
		rawMinConfidence: params.rawMinConfidence,
		rng: params.teacherRng,
	});
	if (!trigger) return;
	void runTeacherJudgment({
		store: params.store,
		runner: params.teacherRunner,
		question: params.question,
		traceId: params.traceId,
		trigger,
		scrubbedInput: cleanEntry.input,
	});
}
