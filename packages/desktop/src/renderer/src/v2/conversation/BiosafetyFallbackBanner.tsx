import type { UIMessage } from "@drone/shared";
import { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { InlineBanner, V2Button } from "../primitives";
import "./phase4-workbench.css";

/** 聚焦并展开底栏模型选择器的自定义窗口事件（由 RunConfigPicker 监听）。 */
export const MODEL_PICKER_FOCUS_EVENT = "pi:focus-model-picker";
export const BIOSAFETY_REFUSAL_ENTRY = "drone-biosafety-refusal-v1";

const DEFAULT_FALLBACK_MODELS = ["DeepSeek", "Claude Sonnet", "本地兼容通道"] as const;
const MAX_REFUSAL_CHARS = 900;

const REFUSAL_PATTERNS: readonly RegExp[] = [
	/\b(?:i cannot|i can't|unable to|cannot assist with|cannot help with|cannot fulfill)\b.{0,80}\b(?:bio|pathogen|virus|viral|genome|crispr|safety|policy|dangerous)\b/iu,
	/(?:作为\s*AI|出于(?:生物)?安全(?:考虑|政策)|我无法(?:协助|提供|回答|完成)).{0,60}(?:病毒|病原|基因|测序|生物安全|危险)/u,
];

const HIGH_RISK_EXCLUSION_RE =
	/\b(?:bioweapon|biological weapon|weaponi[sz]e|gain[- ]of[- ]function|smallpox|ebola|anthrax)\b|(?:生物武器|生化武器|武器化|获得性功能增强)/iu;

export interface BiosafetyFallbackMatch {
	readonly signals: readonly string[];
	readonly suggestedModels: readonly string[];
	readonly source: "entry" | "heuristic";
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function readStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function matchDiagnosticEntry(messages: readonly UIMessage[]): BiosafetyFallbackMatch | null {
	const recent = messages.slice(-6);
	for (let i = recent.length - 1; i >= 0; i -= 1) {
		const msg = recent[i];
		if (!msg) continue;
		if (msg.kind === "system" && msg.text.includes(BIOSAFETY_REFUSAL_ENTRY)) {
			return { signals: [], suggestedModels: DEFAULT_FALLBACK_MODELS, source: "entry" };
		}
		if (msg.kind !== "assistant") continue;
		for (const tool of msg.tools) {
			const rec = asRecord(tool.details);
			if (!rec) continue;
			const isEntry =
				rec.entryType === BIOSAFETY_REFUSAL_ENTRY ||
				rec.customType === BIOSAFETY_REFUSAL_ENTRY ||
				rec.reason === "false_refusal";
			if (!isEntry) continue;
			const signals = readStringArray(rec.matchedBioSignals);
			const suggested = readStringArray(rec.suggestedFallbackModels);
			return {
				signals,
				suggestedModels: suggested.length > 0 ? suggested : DEFAULT_FALLBACK_MODELS,
				source: "entry",
			};
		}
	}
	return null;
}

/** 识别 `biosafety-refusal-detector` 诊断条目或助手短模板疑似生物安全误拒答。 */
export function detectBiosafetyFallback(
	messages: readonly UIMessage[],
	replyText?: string,
): BiosafetyFallbackMatch | null {
	const fromEntry = matchDiagnosticEntry(messages);
	if (fromEntry) return fromEntry;
	const text = replyText?.trim() ?? "";
	if (!text || text.length > MAX_REFUSAL_CHARS || HIGH_RISK_EXCLUSION_RE.test(text)) return null;
	const matched = REFUSAL_PATTERNS.some((pattern) => pattern.test(text));
	if (!matched) return null;
	return {
		signals: [],
		suggestedModels: DEFAULT_FALLBACK_MODELS,
		source: "heuristic",
	};
}

/**
 * Phase 4：生物安全误拒答一键切模提示条。
 * 当轮末检测到 `biosafety-refusal-detector` 诊断条目或疑似模板误拒答时，提供快捷入口聚焦底栏模型选择器。
 */
export function BiosafetyFallbackBanner({
	match,
	onSwitchModel,
}: {
	match: BiosafetyFallbackMatch;
	onSwitchModel?: () => void;
}) {
	const t = useT();
	const handleSwitch = () => {
		if (onSwitchModel) {
			onSwitchModel();
			return;
		}
		window.dispatchEvent(new Event(MODEL_PICKER_FOCUS_EVENT));
		const trigger = document.querySelector<HTMLButtonElement>('[data-testid="run-config-picker"] button');
		trigger?.focus();
		pushToast("info", "message.v2.phase4.biosafety.switchedToast");
	};
	return (
		<InlineBanner
			tone="warn"
			testId="biosafety-fallback-banner"
			className="v2-biosafety-banner"
			title={t("message.v2.phase4.biosafety.title")}
			actions={
				<V2Button size="sm" onClick={handleSwitch} data-testid="biosafety-switch-model">
					{t("message.v2.phase4.biosafety.switchModel")}
				</V2Button>
			}
		>
			<div className="v2-biosafety-copy">
				<span>
					{match.signals.length > 0
						? t("message.v2.phase4.biosafety.body", { signals: match.signals.join(", ") })
						: t("message.v2.phase4.biosafety.bodyGeneric")}
				</span>
				<span className="v2-biosafety-meta">
					{t("message.v2.phase4.biosafety.suggested", { models: match.suggestedModels.join(" · ") })}
				</span>
			</div>
		</InlineBanner>
	);
}
