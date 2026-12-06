import type { DecisionModelConnectionResult, DecisionModelSettings } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { ApiKeyRow, EndpointFieldsRow } from "./DecisionModelFields";
import {
	DEFAULT_DECISION_SETTINGS,
	type DecisionFormState,
	decisionStatusMeta,
	formChanged,
	formFromSettings,
	loadDecisionModelSettings,
	saveDecisionConfigWithOptionalKey,
	saveDecisionKeyWithSettings,
	settingsInputOf,
	testDecisionWithOptionalSave,
	validateDecisionForm,
} from "./decision-model-form";
import { Rows, Segmented, SettingRow, StatusChip } from "./parts";

type T = ReturnType<typeof useT>;
const DM = "settings.v2.modelPicker.decisionModel" as const;

const failToast = (error: unknown) =>
	pushToast("error", "contextMenu.failed", error instanceof Error ? error.message : String(error));

function useDecisionModelState() {
	const [settings, setSettings] = useState<DecisionModelSettings>(DEFAULT_DECISION_SETTINGS);
	const [form, setForm] = useState<DecisionFormState>(() => formFromSettings(DEFAULT_DECISION_SETTINGS));
	const [apiKeyInput, setApiKeyInput] = useState("");
	const [busy, setBusy] = useState(false);
	const [testing, setTesting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [testResult, setTestResult] = useState<DecisionModelConnectionResult | null>(null);

	const apply = (next: DecisionModelSettings) => {
		setSettings(next);
		setForm(formFromSettings(next));
		setError(null);
	};

	useEffect(() => {
		let cancelled = false;
		void loadDecisionModelSettings()
			.then((s) => {
				if (cancelled) return;
				setSettings(s);
				setForm(formFromSettings(s));
				setError(null);
			})
			.catch(failToast);
		return () => {
			cancelled = true;
		};
	}, []);

	const runBusy = (task: () => Promise<void>) => {
		if (busy) return;
		setBusy(true);
		setError(null);
		setTestResult(null);
		void task()
			.catch(failToast)
			.finally(() => setBusy(false));
	};

	return {
		settings,
		form,
		setForm,
		apiKeyInput,
		setApiKeyInput,
		busy,
		testing,
		setTesting,
		error,
		setError,
		testResult,
		setTestResult,
		apply,
		runBusy,
	};
}

function useDecisionModelHandlers(s: ReturnType<typeof useDecisionModelState>, t: T) {
	const resolvePending = () => {
		if (!formChanged(s.form, s.settings)) return { ok: true as const, input: null };
		const checked = validateDecisionForm(s.form, s.settings.enabled, t);
		if (!checked.ok) s.setError(checked.error);
		return checked;
	};
	const onToggle = (v: "on" | "off") => {
		const enabled = v === "on";
		if (enabled === s.settings.enabled) return;
		s.runBusy(async () => {
			s.apply(await getPi().saveDecisionModelSettings(settingsInputOf(s.settings, enabled)));
			pushToast("info", `${DM}.savedToast`);
		});
	};
	const onSaveKey = () => {
		const key = s.apiKeyInput.trim();
		const pending = key ? resolvePending() : null;
		if (!key || !pending?.ok) return;
		s.runBusy(async () => {
			s.apply(await saveDecisionKeyWithSettings(key, pending.input));
			s.setApiKeyInput("");
			pushToast("info", `${DM}.keySavedToast`);
		});
	};
	const onClearKey = () => {
		if (s.busy) return;
		void askConfirm({
			title: t(`${DM}.clearKeyTitle`),
			body: t(`${DM}.clearKeyBody`),
			confirmLabel: t(`${DM}.clearKey`),
			danger: true,
		}).then(
			(ok) =>
				ok &&
				s.runBusy(async () => {
					s.apply(await getPi().clearDecisionModelApiKey());
					pushToast("info", `${DM}.keyClearedToast`);
				}),
		);
	};
	const onSaveConfig = () => {
		const checked = validateDecisionForm(s.form, s.settings.enabled, t);
		if (!checked.ok) return s.setError(checked.error);
		const pendingKey = s.apiKeyInput.trim();
		s.runBusy(async () => {
			const { saved, originReset } = await saveDecisionConfigWithOptionalKey(
				checked.input,
				s.settings.baseUrl,
				pendingKey,
			);
			s.apply(saved);
			if (pendingKey) s.setApiKeyInput("");
			pushToast("info", originReset ? `${DM}.originResetNote` : `${DM}.savedToast`);
		});
	};
	const onTest = () => {
		if (s.busy || s.testing) return;
		const pending = resolvePending();
		if (!pending.ok) return;
		s.setTesting(true);
		s.setError(null);
		s.setTestResult(null);
		void testDecisionWithOptionalSave(pending.input)
			.then(({ saved, result }) => {
				if (saved) s.apply(saved);
				s.setTestResult(result);
			})
			.catch(failToast)
			.finally(() => s.setTesting(false));
	};
	return { onToggle, onSaveKey, onClearKey, onSaveConfig, onTest };
}

/** Jev 决策模型（路由与轻量判别）配置与密钥面板 */
export function DecisionModelSection() {
	const t = useT();
	const [showKey, setShowKey] = useState(false);
	const s = useDecisionModelState();
	const h = useDecisionModelHandlers(s, t);
	const status = decisionStatusMeta(s.settings, t);
	return (
		<Rows>
			<SettingRow
				title={
					<>
						<span>{t(`${DM}.title`)}</span>
						<StatusChip tone={status.tone}>{status.label}</StatusChip>
					</>
				}
				hint={t(`${DM}.hint`)}
				testId="v2-dm-enable-row"
				control={
					<Segmented
						label={t(`${DM}.title`)}
						value={s.settings.enabled ? "on" : "off"}
						options={[
							{ value: "off", label: t(`${DM}.off`) },
							{ value: "on", label: t(`${DM}.on`) },
						]}
						onChange={h.onToggle}
					/>
				}
			/>
			<ApiKeyRow
				apiKeySet={s.settings.apiKeySet}
				apiKeyInput={s.apiKeyInput}
				showKey={showKey}
				busy={s.busy}
				onInput={s.setApiKeyInput}
				onToggleShow={() => setShowKey((prev) => !prev)}
				onSaveKey={h.onSaveKey}
				onClearKey={h.onClearKey}
				t={t}
			/>
			<EndpointFieldsRow
				form={s.form}
				busy={s.busy}
				testing={s.testing}
				error={s.error}
				testResult={s.testResult}
				onChange={(patch) => {
					s.setForm((prev) => ({ ...prev, ...patch }));
					s.setError(null);
				}}
				onResetUrl={() => s.setForm((prev) => ({ ...prev, baseUrl: DEFAULT_DECISION_SETTINGS.baseUrl }))}
				onSaveConfig={h.onSaveConfig}
				onTest={h.onTest}
				t={t}
			/>
		</Rows>
	);
}
