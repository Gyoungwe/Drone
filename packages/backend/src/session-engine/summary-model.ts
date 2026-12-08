import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { disableThinkingOptions } from "../settings/provider-probe-error";

type SummaryTarget = Parameters<ModelRuntime["completeSimple"]>[0];

/**
 * 设置 › 模型提供商「轻量摘要模型」（provider/model）解析成运行时模型。
 * 未设置 → undefined（调用方用会话当前模型）；设置了却找不到 → 报错（不静默换回会话模型）。
 */
export async function summaryModel(
	runtime: { getModel: (provider: string, modelId: string) => unknown },
	getRef: (() => Promise<string | undefined>) | undefined,
): Promise<SummaryTarget | undefined> {
	const ref = await getRef?.();
	if (!ref) return undefined;
	const slash = ref.indexOf("/");
	const model = slash > 0 ? runtime.getModel(ref.slice(0, slash), ref.slice(slash + 1)) : undefined;
	if (!model)
		throw new Error(`Summary model ${ref} is not available; pick another in Settings › Model providers`);
	return model as SummaryTarget;
}

/** 只用轻量摘要模型的一次补全：没设置 → null（调用方不生成）；模型报错或被中止 → 抛错。 */
export type SummaryCompletion = (
	systemPrompt: string,
	text: string,
	maxTokens: number,
) => Promise<string | null>;

export function summaryCompleter(
	getRuntime: () => Promise<Pick<ModelRuntime, "getModel" | "completeSimple">>,
	getRef: () => Promise<string | undefined>,
): SummaryCompletion {
	return async (systemPrompt, text, maxTokens) => {
		if (!(await getRef())) return null;
		const runtime = await getRuntime();
		const model = await summaryModel(runtime, getRef);
		if (!model) return null;
		const response = await runtime.completeSimple(
			model,
			{ systemPrompt, messages: [{ role: "user", content: text, timestamp: Date.now() }] },
			{ maxTokens, maxRetries: 0, ...disableThinkingOptions(model) },
		);
		if (response.stopReason === "error" || response.stopReason === "aborted")
			throw new Error(String(response.errorMessage || `summary model ${response.stopReason}`).slice(0, 300));
		return response.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n")
			.trim();
	};
}
