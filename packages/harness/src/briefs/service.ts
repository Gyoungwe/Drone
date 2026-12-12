import type { SummaryCompletion } from "@drone/shared/harness-contracts/node";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { ModelRef } from "../models/settings.ts";

export {
	BRIEF_BATCH,
	type BriefGeneration,
	type BriefService,
	type BriefView,
	createBriefService,
	type SummaryCompletion,
} from "@drone/shared/harness-contracts/node";

/** Settings › summary model through Pi's registry. A set but unknown model is an error, not a silent switch. */
export function summaryCompleter(registry: ModelRegistry, ref: ModelRef | undefined): SummaryCompletion {
	return async (systemPrompt, text, maxTokens) => {
		if (!ref) return null;
		const model = registry.find(ref.provider, ref.model);
		if (!model) throw new Error(`Summary model ${ref.provider}/${ref.model} is not available`);
		const response = await registry.complete(
			model,
			{ systemPrompt, messages: [{ role: "user", content: text, timestamp: Date.now() }] },
			{ maxTokens, maxRetries: 0 },
		);
		if (response.stopReason === "error" || response.stopReason === "aborted")
			throw new Error(String(response.errorMessage || `summary model ${response.stopReason}`).slice(0, 300));
		return response.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n")
			.trim();
	};
}
