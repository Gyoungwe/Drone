import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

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
