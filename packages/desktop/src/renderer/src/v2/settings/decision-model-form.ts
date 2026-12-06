import type {
	DecisionFallbackReason,
	DecisionModelConnectionResult,
	DecisionModelSettings,
	DecisionModelSettingsInput,
} from "@drone/shared";
import { getPi } from "../../api";
import type { useT } from "../../i18n";
import type { ChipTone } from "./parts";

type T = ReturnType<typeof useT>;

export const DEFAULT_DECISION_SETTINGS: DecisionModelSettings = {
	enabled: false,
	baseUrl: "https://api.typesafe.ai/v1/",
	model: "jev-latest",
	timeoutMs: 1500,
	apiKeySet: false,
};

export interface DecisionFormState {
	baseUrl: string;
	model: string;
	timeoutText: string;
}

export const formFromSettings = (s: DecisionModelSettings): DecisionFormState => ({
	baseUrl: s.baseUrl,
	model: s.model,
	timeoutText: String(s.timeoutMs),
});

export const formChanged = (form: DecisionFormState, s: DecisionModelSettings): boolean =>
	form.baseUrl.trim() !== s.baseUrl ||
	form.model.trim() !== s.model ||
	form.timeoutText.trim() !== String(s.timeoutMs);

export function originOf(url: string): string {
	try {
		return new URL(url).origin;
	} catch {
		return "";
	}
}

export function validateDecisionForm(
	form: DecisionFormState,
	enabled: boolean,
	t: T,
): { ok: true; input: DecisionModelSettingsInput } | { ok: false; error: string } {
	const baseUrl = form.baseUrl.trim();
	if (!/^https?:\/\/\S+$/.test(baseUrl) || !originOf(baseUrl)) {
		return { ok: false, error: t("settings.v2.modelPicker.decisionModel.invalidUrl") };
	}
	const model = form.model.trim();
	if (!model) {
		return { ok: false, error: t("settings.v2.modelPicker.decisionModel.invalidModel") };
	}
	const timeoutMs = Number(form.timeoutText.trim());
	if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10_000) {
		return { ok: false, error: t("settings.v2.modelPicker.decisionModel.invalidTimeout") };
	}
	return { ok: true, input: { enabled, baseUrl, model, timeoutMs } };
}

export function decisionStatusMeta(settings: DecisionModelSettings, t: T): { tone: ChipTone; label: string } {
	if (!settings.enabled) {
		return { tone: "idle", label: t("settings.v2.modelPicker.decisionModel.statusOff") };
	}
	if (!settings.apiKeySet) {
		return { tone: "warn", label: t("settings.v2.modelPicker.decisionModel.statusNeedKey") };
	}
	return { tone: "ok", label: t("settings.v2.modelPicker.decisionModel.statusReady") };
}

export function decisionReasonLabel(reason: DecisionFallbackReason | undefined, t: T): string {
	switch (reason) {
		case "disabled":
			return t("settings.v2.modelPicker.decisionModel.reasonDisabled");
		case "no-key":
			return t("settings.v2.modelPicker.decisionModel.reasonNoKey");
		case "timeout":
			return t("settings.v2.modelPicker.decisionModel.reasonTimeout");
		case "http-error":
			return t("settings.v2.modelPicker.decisionModel.reasonHttpError");
		case "malformed":
			return t("settings.v2.modelPicker.decisionModel.reasonMalformed");
		case "low-confidence":
			return t("settings.v2.modelPicker.decisionModel.reasonLowConfidence");
		default:
			return t("settings.v2.modelPicker.decisionModel.reasonNetwork");
	}
}

export const settingsInputOf = (
	s: DecisionModelSettings,
	enabled = s.enabled,
): DecisionModelSettingsInput => ({
	enabled,
	baseUrl: s.baseUrl,
	model: s.model,
	timeoutMs: s.timeoutMs,
});

export async function loadDecisionModelSettings(): Promise<DecisionModelSettings> {
	return getPi().getDecisionModelSettings();
}

/** 先保存端点配置（如有改动），再写密钥，确保密钥绑定到新 baseUrl 的 origin */
export async function saveDecisionKeyWithSettings(
	key: string,
	pendingInput: DecisionModelSettingsInput | null,
	onSettingsSaved?: (saved: DecisionModelSettings) => void,
): Promise<DecisionModelSettings> {
	const pi = getPi();
	if (pendingInput) {
		const saved = await pi.saveDecisionModelSettings(pendingInput);
		onSettingsSaved?.(saved);
	}
	return pi.setDecisionModelApiKey(key);
}

/** 保存端点配置，若同时输入了新密钥则紧接着绑定写入，并返回是否因切换 origin 导致密钥清空 */
export async function saveDecisionConfigWithOptionalKey(
	input: DecisionModelSettingsInput,
	prevBaseUrl: string,
	pendingKey: string,
	onSettingsSaved?: (saved: DecisionModelSettings) => void,
): Promise<{ saved: DecisionModelSettings; originReset: boolean }> {
	const pi = getPi();
	let saved = await pi.saveDecisionModelSettings(input);
	onSettingsSaved?.(saved);
	if (pendingKey) saved = await pi.setDecisionModelApiKey(pendingKey);
	const originReset = originOf(saved.baseUrl) !== originOf(prevBaseUrl) && !saved.apiKeySet;
	return { saved, originReset };
}

export async function testDecisionWithOptionalSave(
	pendingInput: DecisionModelSettingsInput | null,
): Promise<{ saved?: DecisionModelSettings; result: DecisionModelConnectionResult }> {
	const pi = getPi();
	const saved = pendingInput ? await pi.saveDecisionModelSettings(pendingInput) : undefined;
	const result = await pi.testDecisionModelConnection();
	return { saved, result };
}
