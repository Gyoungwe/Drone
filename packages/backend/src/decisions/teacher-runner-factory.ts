import type {
	OneShotRuntimeModel,
	OneShotTextRequest,
	OneShotTextResult,
} from "../session-engine/one-shot-text";
import { resolveDefaultMainModel } from "../session-engine/one-shot-text";
import type { ModelRuntime } from "../session-engine/sdk";
import { TEACHER_MAX_TOKENS, type TeacherModelRunner } from "./teacher-judge";

export const DEFAULT_TEACHER_TIMEOUT_MS = 10_000;

export interface TeacherRunnerFactoryDeps {
	/** Returns the active session's main model if a session is currently open. */
	readonly getActiveModel: () => OneShotRuntimeModel | undefined;
	/** Lazily retrieves Pi's ModelRuntime to resolve default model and run one-shot completion. */
	readonly getModelRuntime: () => Promise<Pick<ModelRuntime, "getModel" | "completeSimple">>;
	/** Optional override for resolving the default model when no session is active. */
	readonly resolveDefaultModel?: (runtime: Pick<ModelRuntime, "getModel">) => OneShotRuntimeModel | undefined;
	/** Optional override for one-shot completion (test seam). */
	readonly runOneShot?: (
		runtime: Pick<ModelRuntime, "completeSimple">,
		req: OneShotTextRequest,
	) => Promise<OneShotTextResult | undefined>;
	readonly timeoutMs?: number;
}

const TEACHER_SYSTEM_PROMPT =
	"You are a concise structured decision judge. Output ONLY valid compact JSON matching the requested schema.";

const LOCAL_OPENAI_PROVIDER_RE = /^(?:strata|ollama|local|lmstudio|vllm|llamacpp)$/i;
const THINKING_OPENAI_MODEL_RE = /(?:^|[/:\-_.\s])(?:qwen|deepseek|glm|strata)(?:[0-9]|$|[/:\-_.\s])/i;
const PRIVATE_HOST_RE =
	/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d+)?(?:\/|$)/i;

function shouldDisableOpenAiThinkingParams(model: OneShotRuntimeModel): boolean {
	const rec = model as { api?: unknown; provider?: unknown; id?: unknown; baseUrl?: unknown };
	const api = typeof rec.api === "string" ? rec.api : undefined;
	if (api && api !== "openai-completions") return false;
	const provider = typeof rec.provider === "string" ? rec.provider : "";
	const id = typeof rec.id === "string" ? rec.id : "";
	const baseUrl = typeof rec.baseUrl === "string" ? rec.baseUrl : "";
	if (LOCAL_OPENAI_PROVIDER_RE.test(provider)) return true;
	if (PRIVATE_HOST_RE.test(baseUrl)) return true;
	return provider !== "openai" && THINKING_OPENAI_MODEL_RE.test(id);
}

/**
 * Executes a bounded one-shot completion with thinking explicitly disabled so short `<=128` token
 * teacher calls never burn their entire output budget inside `<think>` blocks.
 */
async function runTeacherOneShot(
	runtime: Pick<ModelRuntime, "completeSimple">,
	req: OneShotTextRequest,
): Promise<OneShotTextResult | undefined> {
	if (!req.model?.provider || !req.model?.id) return undefined;
	const timeoutMs = Number.isFinite(req.timeoutMs) ? Math.max(1, Math.floor(req.timeoutMs)) : 10_000;
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<undefined>((resolve) => {
		timer = setTimeout(() => {
			controller.abort();
			resolve(undefined);
		}, timeoutMs);
	});
	const samplingParams = shouldDisableOpenAiThinkingParams(req.model)
		? { enable_thinking: false, chat_template_kwargs: { enable_thinking: false } }
		: undefined;
	const completion = Promise.resolve()
		.then(() =>
			runtime.completeSimple(
				req.model,
				{
					...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
					messages: [{ role: "user", content: req.prompt, timestamp: Date.now() }],
				},
				{
					maxTokens: req.maxTokens,
					maxRetries: 0,
					signal: controller.signal,
					timeoutMs,
					reasoning: undefined,
					...(samplingParams ? { samplingParams } : {}),
				},
			),
		)
		.catch(() => undefined);
	try {
		const response = await Promise.race([completion, deadline]);
		if (!response || controller.signal.aborted) return undefined;
		if (response.stopReason === "error" || response.stopReason === "aborted") return undefined;
		if (!Array.isArray(response.content)) return undefined;
		const text = response.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n")
			.trim();
		if (!text) return undefined;
		return { model: `${req.model.provider}/${req.model.id}`, text };
	} catch {
		return undefined;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Builds an async, non-blocking production TeacherModelRunner that reuses the active or default
 * configured main model, enforces `maxTokens <= 128` and an independent timeout, explicitly
 * disables thinking/reasoning, preserves the exact `provider/model-id` for fail-closed
 * `classifyLicenseTier`, and silently returns `undefined` on any unavailability or error.
 */
export function createTeacherRunner(deps: TeacherRunnerFactoryDeps): TeacherModelRunner {
	const timeoutMs = deps.timeoutMs ?? DEFAULT_TEACHER_TIMEOUT_MS;
	const resolveDefault = deps.resolveDefaultModel ?? ((runtime) => resolveDefaultMainModel(runtime));
	const execute = deps.runOneShot ?? runTeacherOneShot;

	return async ({ prompt, maxTokens }) => {
		try {
			const runtime = await deps.getModelRuntime();
			const model = deps.getActiveModel() ?? resolveDefault(runtime);
			if (!model) return undefined;
			const cappedMaxTokens = Number.isFinite(maxTokens)
				? Math.max(1, Math.min(TEACHER_MAX_TOKENS, Math.floor(maxTokens)))
				: TEACHER_MAX_TOKENS;
			const result = await execute(runtime, {
				model,
				prompt,
				maxTokens: cappedMaxTokens,
				timeoutMs,
				systemPrompt: TEACHER_SYSTEM_PROMPT,
			});
			if (!result?.text.trim()) return undefined;
			return { model: result.model, text: result.text };
		} catch {
			return undefined;
		}
	};
}
