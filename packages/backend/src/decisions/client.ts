import type { DecisionFallbackReason } from "@drone/shared";
import {
	type ClassifierContext,
	type ClassifierModel,
	type ClassifierResult,
	classifySystemOne,
} from "../session-engine/sdk";
import type { DecisionQuestionSpec, DecisionValue } from "./questions";

/** One answer: the value and how sure the model is of that value (0–1). */
export interface DecisionVerdict {
	readonly value: DecisionValue;
	readonly confidence: number;
}

export interface DecisionEndpoint {
	readonly baseUrl: string;
	readonly model: string;
	readonly apiKey: string;
	readonly timeoutMs: number;
	readonly fetch?: typeof fetch;
}

export interface DecisionUsage {
	readonly input: number;
	readonly output: number;
}

export type ModelOutcome =
	| { readonly ok: true; readonly verdicts: Record<string, DecisionVerdict>; readonly usage?: DecisionUsage }
	| {
			readonly ok: false;
			readonly reason: Exclude<DecisionFallbackReason, "disabled" | "no-key" | "low-confidence">;
			readonly status?: number;
			readonly usage?: DecisionUsage;
	  };

/** A System One classifier at the configured address; any service speaking the protocol works. */
function classifierModel(endpoint: DecisionEndpoint): ClassifierModel<string> {
	return {
		type: "classifier",
		id: endpoint.model,
		name: endpoint.model,
		api: "typesafe-system-one",
		provider: "drone-decision-model",
		baseUrl: endpoint.baseUrl,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
	};
}

const unit = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;

function verdictFor(
	question: DecisionQuestionSpec["questions"][string],
	answer: ClassifierResult["answers"][string] | undefined,
): DecisionVerdict | undefined {
	if (!answer || answer.type !== question.type) return undefined;
	if (answer.type === "bool") {
		if (!unit(answer.probability)) return undefined;
		const yes = answer.probability >= 0.5;
		return { value: yes, confidence: yes ? answer.probability : 1 - answer.probability };
	}
	if (answer.type === "choice") {
		if (question.type !== "choice" || !Object.hasOwn(question.criteria, answer.choice)) return undefined;
		const confidence = answer.probabilities[answer.choice] ?? answer.confidence;
		return unit(confidence) ? { value: answer.choice, confidence } : undefined;
	}
	return unit(answer.score) && unit(answer.confidence)
		? { value: answer.score, confidence: answer.confidence }
		: undefined;
}

/** Every sub-question answered with a well-formed value, or undefined. */
export function readVerdicts(
	spec: DecisionQuestionSpec,
	answers: ClassifierResult["answers"],
): Record<string, DecisionVerdict> | undefined {
	const verdicts: Record<string, DecisionVerdict> = {};
	for (const [id, question] of Object.entries(spec.questions)) {
		const verdict = verdictFor(question, answers[id]);
		if (!verdict) return undefined;
		verdicts[id] = verdict;
	}
	return verdicts;
}

/**
 * One request, no retries, bounded by the endpoint timeout. Pi's classifier never throws; the
 * wrapped fetch tells a refused connection, an HTTP error and a malformed answer apart.
 */
export async function askDecisionModel(
	endpoint: DecisionEndpoint,
	spec: DecisionQuestionSpec,
	context: ClassifierContext,
): Promise<ModelOutcome> {
	const transport: { status?: number; failed?: boolean } = {};
	const send = endpoint.fetch ?? globalThis.fetch;
	const tracked: typeof fetch = async (input, init) => {
		try {
			// A redirect would carry the command text to an address the user never configured.
			const response = await send(input, { ...init, redirect: "error" });
			transport.status = response.status;
			return response;
		} catch (error) {
			transport.failed = true;
			throw error;
		}
	};
	const signal = AbortSignal.timeout(endpoint.timeoutMs);
	const result = await classifySystemOne(classifierModel(endpoint), context, {
		apiKey: endpoint.apiKey,
		signal,
		maxRetries: 0,
		fetch: tracked,
	});
	const usage = result.usage ? { input: result.usage.input, output: result.usage.output } : undefined;
	const status = transport.status;
	if (signal.aborted) return { ok: false, reason: "timeout", status, usage };
	if (result.stopReason === "stop") {
		const verdicts = readVerdicts(spec, result.answers);
		if (verdicts) return { ok: true, verdicts, usage };
		return { ok: false, reason: "malformed", status, usage };
	}
	if (transport.failed) return { ok: false, reason: "network", usage };
	if (status !== undefined && status >= 400) return { ok: false, reason: "http-error", status, usage };
	return { ok: false, reason: "malformed", status, usage };
}
