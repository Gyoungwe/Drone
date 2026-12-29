import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { disableThinkingOptions } from "../settings/provider-probe-error";
import { defaultLanEndpointGuard, type LanEndpointGuard } from "./lan-endpoint-guard";

const SUMMARY_COMPLETER_TIMEOUT_MS = 15_000;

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
	options?: { readonly lanGuard?: Pick<LanEndpointGuard, "assertReachable"> },
): SummaryCompletion {
	const lanGuard = options?.lanGuard ?? defaultLanEndpointGuard;
	return async (systemPrompt, text, maxTokens) => {
		if (!(await getRef())) return null;
		const runtime = await getRuntime();
		const model = await summaryModel(runtime, getRef);
		if (!model) return null;
		const signal = AbortSignal.timeout(SUMMARY_COMPLETER_TIMEOUT_MS);
		await lanGuard.assertReachable((model as { readonly baseUrl?: string }).baseUrl, {
			signal,
		});
		const response = await runtime.completeSimple(
			model,
			{ systemPrompt, messages: [{ role: "user", content: text, timestamp: Date.now() }] },
			{ maxTokens, maxRetries: 0, signal, ...disableThinkingOptions(model) },
		);
		if (response.stopReason === "error" || response.stopReason === "aborted")
			throw new Error(String(response.errorMessage || `summary model ${response.stopReason}`).slice(0, 300));
		return response.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n")
			.trim();
	};
}

export const LAYA_SUMMARY_MODEL_NOTICE_KEY = "laya-summary-model-missing";
export const LAYA_SUMMARY_MODEL_NOTICE_TEXT =
	"已开启 Laya 记忆门控，但尚未配置轻量摘要模型；请在「设置 › 模型与供应商」配置轻量摘要模型以启用记忆沉淀提案。";

export interface LayaSummaryModelNoticeDeps {
	readonly isLayaEnabled: () => Promise<boolean>;
	readonly getSummaryModel: () => Promise<string | undefined>;
	readonly emitStatus: (sessionId: string, key: string, text: string) => void;
}

export interface LayaSummaryModelNotifier {
	notifyOnAgentSettled(sessionId: string): Promise<boolean>;
	reset(): void;
}

/**
 * Process-wide once-only gentle status notice on `agent_settled` when Laya is enabled
 * without a configured summaryModel / translationModel. Never falls back to `ctx.model`.
 */
export function createLayaSummaryModelNotifier(deps: LayaSummaryModelNoticeDeps): LayaSummaryModelNotifier {
	let notified = false;
	let inFlight: Promise<boolean> | null = null;

	return {
		notifyOnAgentSettled: (sessionId: string): Promise<boolean> => {
			if (notified) return Promise.resolve(false);
			if (inFlight) return inFlight;
			inFlight = (async () => {
				try {
					const enabled = await deps.isLayaEnabled();
					if (!enabled) return false;
					const configured = (await deps.getSummaryModel())?.trim();
					if (configured) return false;
					if (notified) return false;
					notified = true;
					deps.emitStatus(sessionId, LAYA_SUMMARY_MODEL_NOTICE_KEY, LAYA_SUMMARY_MODEL_NOTICE_TEXT);
					return true;
				} catch {
					return false;
				} finally {
					inFlight = null;
				}
			})();
			return inFlight;
		},
		reset: () => {
			notified = false;
			inFlight = null;
		},
	};
}

export function createHostLayaSummaryNotifier(host: {
	readonly fastbrain?: {
		readonly decisionModel: { getSettings(): Promise<{ enabled: boolean }> };
	};
	readonly models: {
		getSummaryModel(): Promise<string | null | undefined>;
		getTranslationModel(): Promise<string | null | undefined>;
	};
	emitEvent(sessionId: string, event: { type: "extension_status"; key: string; text: string }): void;
}): (sessionId: string) => void {
	const notifier = createLayaSummaryModelNotifier({
		isLayaEnabled: async () => {
			const settings = await host.fastbrain?.decisionModel.getSettings();
			return settings?.enabled === true;
		},
		getSummaryModel: async () =>
			(await host.models.getSummaryModel())?.trim() ||
			(await host.models.getTranslationModel())?.trim() ||
			undefined,
		emitStatus: (sessionId, key, text) => host.emitEvent(sessionId, { type: "extension_status", key, text }),
	});
	return (sessionId: string) => {
		void notifier.notifyOnAgentSettled(sessionId);
	};
}
