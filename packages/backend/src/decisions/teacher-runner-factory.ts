import type {
	OneShotRuntimeModel,
	OneShotTextRequest,
	OneShotTextResult,
} from "../session-engine/one-shot-text";
import { resolveDefaultMainModel, runOneShotText } from "../session-engine/one-shot-text";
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

/**
 * Builds an async, non-blocking production TeacherModelRunner that reuses the active or default
 * configured main model, enforces `maxTokens <= 128` and an independent timeout, preserves the
 * exact `provider/model-id` for fail-closed `classifyLicenseTier`, and silently returns `undefined`
 * on any unavailability or error.
 */
export function createTeacherRunner(deps: TeacherRunnerFactoryDeps): TeacherModelRunner {
	const timeoutMs = deps.timeoutMs ?? DEFAULT_TEACHER_TIMEOUT_MS;
	const resolveDefault = deps.resolveDefaultModel ?? ((runtime) => resolveDefaultMainModel(runtime));
	const execute = deps.runOneShot ?? runOneShotText;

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
