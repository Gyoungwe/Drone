import type { DecisionModelConnectionResult, DecisionModelSettings, DecisionPointKey } from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { ApiKeyRow, AvailableModelsRow, ConnectionBanner, UsagePointsRow } from "./DecisionModelFields";
import { DEFAULT_DECISION_SETTINGS, decisionStatusMeta, JEV_LATEST_ALIAS } from "./decision-model-form";
import { useJevSettingsFocus } from "./jev-focus-store";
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
			if (result.ok) {
				setSettings((prev) => {
					if (!prev.apiKeySet) return prev;
					const nextAvailable = result.availableModels?.length
						? result.availableModels
						: prev.availableModels;
					const nextResolved =
						result.availableModels?.[0] ??
						(!prev.selectedModel && result.model ? result.model : prev.resolvedModel);
					if (nextResolved === prev.resolvedModel && nextAvailable === prev.availableModels) return prev;
					return {
						...prev,
						...(nextResolved ? { resolvedModel: nextResolved } : {}),
						...(nextAvailable ? { availableModels: nextAvailable } : {}),
					};
				});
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
	const onTogglePoint = (key: DecisionPointKey) => {
		const nextPoints = { ...s.settings.points, [key]: !s.settings.points[key] };
		s.runBusy(async () => {
			s.setSettings(
				await getPi().saveDecisionModelSettings({ enabled: s.settings.enabled, points: nextPoints }),
			);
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
	const onSelectModel = (model: string) => {
		const current = s.settings.selectedModel ?? JEV_LATEST_ALIAS;
		if (model === current) return;
		s.runBusy(async () => {
			s.setSettings(
				await getPi().saveDecisionModelSettings({ enabled: s.settings.enabled, selectedModel: model }),
			);
			pushToast("info", `${DM}.modelSwitchedToast`, model);
		});
	};
	const onTest = () => {
		if (s.busy || s.testing) return;
		void s.runTest();
	};
	return { onToggle, onTogglePoint, onSaveKey, onClearKey, onSelectModel, onTest };
}

function DecisionModelCompactControl(p: {
	enabled: boolean;
	apiKeySet: boolean;
	expanded: boolean;
	busy: boolean;
	testing: boolean;
	onToggle: (v: "on" | "off") => void;
	onTest: () => void;
	onToggleExpand: () => void;
	t: T;
}) {
	const { t } = p;
	return (
		<div className="v2-dm-compact-actions">
			<Segmented
				label={t(`${DM}.title`)}
				value={p.enabled ? "on" : "off"}
				options={[
					{ value: "off", label: t(`${DM}.off`) },
					{ value: "on", label: t(`${DM}.on`) },
				]}
				onChange={p.onToggle}
			/>
			{p.apiKeySet && !p.expanded && (
				<button
					type="button"
					className="v2-set-btn"
					data-testid="v2-dm-quick-test-btn"
					disabled={p.busy || p.testing}
					onClick={p.onTest}
				>
					{t(`${DM}.quickTest`)}
				</button>
			)}
			<button
				type="button"
				className="v2-set-btn"
				data-testid="v2-dm-expand-btn"
				aria-expanded={p.expanded}
				aria-controls="v2-dm-panel"
				onClick={p.onToggleExpand}
			>
				{t(p.expanded ? `${DM}.collapse` : `${DM}.configure`)}
			</button>
		</div>
	);
}

function DecisionModelExpandedPanel({
	s,
	h,
	showKey,
	onToggleShow,
	t,
}: {
	s: State;
	h: ReturnType<typeof useDecisionModelHandlers>;
	showKey: boolean;
	onToggleShow: () => void;
	t: T;
}) {
	return (
		<div id="v2-dm-panel" className="v2-dm-panel" data-testid="v2-dm-panel">
			<ApiKeyRow
				apiKeySet={s.settings.apiKeySet}
				resolvedModel={s.settings.resolvedModel}
				apiKeyInput={s.apiKeyInput}
				showKey={showKey}
				busy={s.busy}
				testing={s.testing}
				testResult={s.testResult}
				onInput={s.setApiKeyInput}
				onToggleShow={onToggleShow}
				onSaveKey={h.onSaveKey}
				onClearKey={h.onClearKey}
				onTest={h.onTest}
				t={t}
			/>
			<AvailableModelsRow
				apiKeySet={s.settings.apiKeySet}
				resolvedModel={s.settings.resolvedModel}
				selectedModel={s.settings.selectedModel}
				availableModels={s.settings.availableModels}
				busy={s.busy}
				testing={s.testing}
				onSelectModel={h.onSelectModel}
				onRefresh={h.onTest}
				t={t}
			/>
			<UsagePointsRow
				enabled={s.settings.enabled}
				points={s.settings.points}
				busy={s.busy}
				onTogglePoint={h.onTogglePoint}
				t={t}
			/>
		</div>
	);
}

/** Jev 决策模型（默认折叠单行，展开后含密钥、连接探测与 3 个独立科研决策点开关） */
export function DecisionModelSection() {
	const t = useT();
	const pendingSeq = useJevSettingsFocus((state) => state.pendingSeq);
	const [expanded, setExpanded] = useState(pendingSeq > 0);
	const [showKey, setShowKey] = useState(false);
	const sectionRef = useRef<HTMLDivElement>(null);
	const s = useDecisionModelState();
	const h = useDecisionModelHandlers(s, t, () => setShowKey(false));
	const status = decisionStatusMeta(s.settings, t);

	useEffect(() => {
		if (pendingSeq <= 0) return;
		setExpanded(true);
		useJevSettingsFocus.getState().ackExpand();
		sectionRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
	}, [pendingSeq]);

	return (
		<div ref={sectionRef} data-testid="v2-dm-section">
			<Rows>
				<SettingRow
					title={
						<>
							<span>{t(`${DM}.title`)}</span>
							<StatusChip tone={status.tone}>{status.label}</StatusChip>
						</>
					}
					hint={expanded ? t(`${DM}.hint`) : undefined}
					testId="v2-dm-enable-row"
					control={
						<DecisionModelCompactControl
							enabled={s.settings.enabled}
							apiKeySet={s.settings.apiKeySet}
							expanded={expanded}
							busy={s.busy}
							testing={s.testing}
							onToggle={h.onToggle}
							onTest={h.onTest}
							onToggleExpand={() => setExpanded((prev) => !prev)}
							t={t}
						/>
					}
				>
					{!expanded && (s.testing || s.testResult) && (
						<ConnectionBanner
							testing={s.testing}
							result={s.testResult}
							resolvedModel={s.settings.resolvedModel}
							t={t}
						/>
					)}
				</SettingRow>
				{expanded && (
					<DecisionModelExpandedPanel
						s={s}
						h={h}
						showKey={showKey}
						onToggleShow={() => setShowKey((prev) => !prev)}
						t={t}
					/>
				)}
			</Rows>
		</div>
	);
}
