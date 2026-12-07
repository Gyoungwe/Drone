import { getAgentDir, type ModelRuntime, SettingsManager } from "./sdk";

export type OneShotRuntimeModel = Parameters<ModelRuntime["completeSimple"]>[0];

export interface OneShotTextRequest {
	readonly model: OneShotRuntimeModel;
	readonly prompt: string;
	readonly maxTokens: number;
	readonly timeoutMs: number;
	readonly systemPrompt?: string;
}

export interface OneShotTextResult {
	readonly model: string;
	readonly text: string;
}

/**
 * Resolves the user's configured default main model from Pi SettingsManager via ModelRuntime.
 * Returns undefined safely if no default provider/model is configured or available.
 */
export function resolveDefaultMainModel(
	runtime: Pick<ModelRuntime, "getModel">,
	agentDir = getAgentDir(),
): OneShotRuntimeModel | undefined {
	try {
		const settings = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
		const provider = settings.getDefaultProvider();
		const modelId = settings.getDefaultModel();
		if (!provider || !modelId) return undefined;
		return runtime.getModel(provider, modelId) as OneShotRuntimeModel | undefined;
	} catch {
		return undefined;
	}
}

/**
 * Executes a single bounded non-streaming text completion through Pi's ModelRuntime.
 * Enforces hard timeout with AbortController + Promise.race, maxRetries: 0, and absorbs all errors.
 */
export async function runOneShotText(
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
	const completion = Promise.resolve()
		.then(() =>
			runtime.completeSimple(
				req.model,
				{
					...(req.systemPrompt ? { systemPrompt: req.systemPrompt } : {}),
					messages: [{ role: "user", content: req.prompt, timestamp: Date.now() }],
				},
				{ maxTokens: req.maxTokens, maxRetries: 0, signal: controller.signal, timeoutMs },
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
