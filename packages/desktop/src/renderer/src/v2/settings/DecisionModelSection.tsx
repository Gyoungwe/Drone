import type { DecisionModelConnectionResult, DecisionModelSettings } from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { ApiKeyRow, UsagePointsRow } from "./DecisionModelFields";
import { DEFAULT_DECISION_SETTINGS, decisionStatusMeta } from "./decision-model-form";
import { Rows, Segmented, SettingRow, StatusChip } from "./parts";

type T = ReturnType<typeof useT>;
const DM = "settings.v2.modelPicker.decisionModel" as const;

const failToast = (error: unknown) =>
	pushToast("error", "contextMenu.failed", error instanceof Error ? error.message : String(error));

function useDecisionModelState() {
	const [settings, setSettings] = useState<DecisionModelSettings>(DEFAULT_DECISION_SETTINGS);
	const [apiKeyInput, setApiKeyInput] = useState("");
	const [busy, setBusy] = useState(false);
	const [testing, setTesting] = useState(false);
	const [testResult, setTestResult] = useState<DecisionModelConnectionResult | null>(null);
	const seqRef = useRef(0);
	const mountedRef = useRef(true);
	const isCurrent = (seq: number) => mountedRef.current && seq === seqRef.current;

	useEffect(() => {
		mountedRef.current = true;
		const seq = ++seqRef.current;
		void Promise.resolve()
			.then(() => getPi().getDecisionModelSettings())
			.then((s) => {
				if (mountedRef.current && seq === seqRef.current) setSettings(s);
			})
			.catch((error) => {
				if (mountedRef.current && seq === seqRef.current) failToast(error);
			});
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const runTest = async () => {
		const seq = ++seqRef.current;
		setTesting(true);
		setTestResult(null);
		try {
			const result = await getPi().testDecisionModelConnection();
			if (!isCurrent(seq)) return;
			setTestResult(result);
			if (result.ok && result.model) {
				setSettings((prev) =>
					!prev.apiKeySet || prev.resolvedModel === result.model
						? prev
						: { ...prev, resolvedModel: result.model },
				);
			}
		} catch (error) {
			if (isCurrent(seq)) failToast(error);
		} finally {
			if (isCurrent(seq)) setTesting(false);
		}
	};

	const runBusy = (task: () => Promise<void>) => {
		if (busy) return;
		seqRef.current += 1;
		setBusy(true);
		setTesting(false);
		setTestResult(null);
		void task()
			.catch((error) => {
				if (mountedRef.current) failToast(error);
			})
			.finally(() => {
				if (mountedRef.current) setBusy(false);
			});
	};

	return { settings, setSettings, apiKeyInput, setApiKeyInput, busy, testing, testResult, runTest, runBusy };
}

type State = ReturnType<typeof useDecisionModelState>;

function useDecisionModelHandlers(s: State, t: T, hideKey: () => void) {
	const onToggle = (v: "on" | "off") => {
		const enabled = v === "on";
		if (enabled === s.settings.enabled) return;
		s.runBusy(async () => {
			s.setSettings(await getPi().saveDecisionModelSettings({ enabled }));
			pushToast("info", `${DM}.savedToast`);
		});
	};
	const onSaveKey = () => {
		const key = s.apiKeyInput.trim();
		if (!key) return;
		s.runBusy(async () => {
			s.setSettings(await getPi().setDecisionModelApiKey(key));
			s.setApiKeyInput("");
			hideKey();
			pushToast("info", `${DM}.keySavedToast`);
			await s.runTest();
		});
	};
	const onClearKey = () => {
		if (s.busy || s.testing) return;
		void askConfirm({
			title: t(`${DM}.clearKeyTitle`),
			body: t(`${DM}.clearKeyBody`),
			confirmLabel: t(`${DM}.clearKey`),
			danger: true,
		}).then(
			(ok) =>
				ok &&
				s.runBusy(async () => {
					s.setSettings(await getPi().clearDecisionModelApiKey());
					hideKey();
					pushToast("info", `${DM}.keyClearedToast`);
				}),
		);
	};
	const onTest = () => {
		if (s.busy || s.testing) return;
		void s.runTest();
	};
	return { onToggle, onSaveKey, onClearKey, onTest };
}

/** Jev 决策模型（密钥、状态开关、连接探测与 3 个科研决策点说明） */
export function DecisionModelSection() {
	const t = useT();
	const [showKey, setShowKey] = useState(false);
	const s = useDecisionModelState();
	const h = useDecisionModelHandlers(s, t, () => setShowKey(false));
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
				resolvedModel={s.settings.resolvedModel}
				apiKeyInput={s.apiKeyInput}
				showKey={showKey}
				busy={s.busy}
				testing={s.testing}
				testResult={s.testResult}
				onInput={s.setApiKeyInput}
				onToggleShow={() => setShowKey((prev) => !prev)}
				onSaveKey={h.onSaveKey}
				onClearKey={h.onClearKey}
				onTest={h.onTest}
				t={t}
			/>
			<UsagePointsRow t={t} />
		</Rows>
	);
}
