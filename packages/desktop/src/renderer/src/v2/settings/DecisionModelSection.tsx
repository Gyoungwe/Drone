import type {
	DecisionModelConnectionResult,
	DecisionModelEngine,
	DecisionModelSettings,
	DecisionPointKey,
} from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { MobileDecisionEngineCard } from "../mobile/MobileDecisionCard";
import { useIsMobileLayout } from "../mobile/use-mobile-layout";
import { Switch, V2Button } from "../primitives";
import { DecisionCorpusCard } from "./DecisionCorpusCard";
import { ApiKeyRow, AvailableModelsRow, ConnectionBanner, UsagePointsRow } from "./DecisionModelFields";
import { DEFAULT_DECISION_SETTINGS, JEV_LATEST_ALIAS } from "./decision-model-form";
import { useJevSettingsFocus } from "./jev-focus-store";
import { DecisionEngineSwitchRow, LocalLayaFields, resolveDecisionStatusMeta } from "./LocalLayaFields";
import { Rows, SettingRow, StatusChip } from "./parts";

type T = ReturnType<typeof useT>;
const DM = "settings.v2.modelPicker.decisionModel" as const;

const failToast = (error: unknown) =>
	pushToast("error", "contextMenu.failed", error instanceof Error ? error.message : String(error));

function applyProbeResult(
	prev: DecisionModelSettings,
	result: DecisionModelConnectionResult,
): DecisionModelSettings {
	if (!prev.apiKeySet) return prev;
	const nextAvailable = result.availableModels?.length ? result.availableModels : prev.availableModels;
	const nextResolved =
		result.availableModels?.[0] ?? (!prev.selectedModel && result.model ? result.model : prev.resolvedModel);
	if (nextResolved === prev.resolvedModel && nextAvailable === prev.availableModels) return prev;
	return {
		...prev,
		...(nextResolved ? { resolvedModel: nextResolved } : {}),
		...(nextAvailable ? { availableModels: nextAvailable } : {}),
	};
}

function useDecisionModelState() {
	const [settings, setSettings] = useState<DecisionModelSettings>(DEFAULT_DECISION_SETTINGS);
	const [apiKeyInput, setApiKeyInput] = useState("");
	const [busy, setBusy] = useState(false);
	const [testing, setTesting] = useState(false);
	const [testResult, setTestResult] = useState<DecisionModelConnectionResult | null>(null);
	const seqRef = useRef(0);
	const mountedRef = useRef(true);
	const engineRef = useRef<DecisionModelEngine | undefined>(undefined);
	engineRef.current = settings.engine;
	const isCurrent = (seq: number) => mountedRef.current && seq === seqRef.current;

	useEffect(() => {
		mountedRef.current = true;
		const seq = ++seqRef.current;
		let unsub: (() => void) | undefined;
		void Promise.resolve()
			.then(() => {
				const pi = getPi();
				unsub = pi.onLocalLayaProgress?.((localLaya) => {
					if (mountedRef.current) setSettings((prev) => ({ ...prev, localLaya }));
				});
				return pi.getDecisionModelSettings();
			})
			.then((s) => {
				if (mountedRef.current && seq === seqRef.current) setSettings(s);
			})
			.catch((error) => {
				if (mountedRef.current && seq === seqRef.current) failToast(error);
			});
		return () => {
			mountedRef.current = false;
			unsub?.();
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
				setSettings((prev) => applyProbeResult(prev, result));
				if (engineRef.current === "laya-local") {
					const latest = await getPi()
						.getDecisionModelSettings()
						.catch(() => null);
					if (latest?.localLaya && isCurrent(seq)) {
						setSettings((prev) => ({ ...prev, localLaya: latest.localLaya }));
					}
				}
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
	const save = (
		patch: Partial<Parameters<ReturnType<typeof getPi>["saveDecisionModelSettings"]>[0]>,
		toastKey: Parameters<typeof pushToast>[1],
		arg?: string,
	) =>
		s.runBusy(async () => {
			s.setSettings(await getPi().saveDecisionModelSettings({ enabled: s.settings.enabled, ...patch }));
			pushToast("info", toastKey, arg);
		});
	const onToggle = (v: "on" | "off") => {
		const enabled = v === "on";
		if (enabled !== s.settings.enabled) save({ enabled }, `${DM}.savedToast`);
	};
	const onTogglePoint = (key: DecisionPointKey) =>
		save({ points: { ...s.settings.points, [key]: !s.settings.points[key] } }, `${DM}.savedToast`);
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
	const onSelectModel = (selectedModel: string) => {
		if (selectedModel !== (s.settings.selectedModel ?? JEV_LATEST_ALIAS)) {
			save({ selectedModel }, `${DM}.modelSwitchedToast`, selectedModel);
		}
	};
	const onToggleCorpusCapture = (corpusCaptureEnabled: boolean) => {
		if (corpusCaptureEnabled !== s.settings.corpusCaptureEnabled) {
			save({ corpusCaptureEnabled }, `${DM}.corpusCaptureSavedToast`);
		}
	};
	const onSelectEngine = (engine: DecisionModelEngine) => {
		if (engine !== (s.settings.engine ?? "typesafe-cloud")) save({ engine }, `${DM}.engineSwitchedToast`);
	};
	const onTest = () => {
		if (!s.busy && !s.testing) void s.runTest();
	};
	return {
		onToggle,
		onTogglePoint,
		onToggleCorpusCapture,
		onSaveKey,
		onClearKey,
		onSelectModel,
		onSelectEngine,
		onTest,
	};
}

function DecisionModelCompactControl(p: {
	enabled: boolean;
	expanded: boolean;
	busy: boolean;
	mobile: boolean;
	onToggle: (v: "on" | "off") => void;
	onToggleExpand: () => void;
	t: T;
}) {
	const { t } = p;
	return (
		<div className="v2-dm-compact-actions">
			{!p.mobile && (
				<Switch
					checked={p.enabled}
					disabled={p.busy}
					aria-label={t(`${DM}.title`)}
					data-testid="v2-dm-master-switch"
					onCheckedChange={(checked) => p.onToggle(checked ? "on" : "off")}
				/>
			)}
			<V2Button
				size={p.mobile ? "touch" : "sm"}
				variant="secondary"
				data-testid="v2-dm-expand-btn"
				aria-expanded={p.expanded}
				aria-controls="v2-dm-panel"
				onClick={p.onToggleExpand}
			>
				{t(p.expanded ? `${DM}.collapse` : `${DM}.configure`)}
			</V2Button>
		</div>
	);
}

function CloudEngineFields(p: {
	s: State;
	h: ReturnType<typeof useDecisionModelHandlers>;
	showKey: boolean;
	onToggleShow: () => void;
	t: T;
}) {
	const { s, h, showKey, onToggleShow, t } = p;
	return (
		<>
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
		</>
	);
}

function DecisionModelExpandedPanel(p: {
	s: State;
	h: ReturnType<typeof useDecisionModelHandlers>;
	showKey: boolean;
	mobile: boolean;
	onToggleShow: () => void;
	t: T;
}) {
	const { s, h, showKey, mobile, onToggleShow, t } = p;
	if (mobile) {
		return (
			<div id="v2-dm-panel" className="v2-dm-panel" data-testid="v2-dm-panel">
				<MobileDecisionEngineCard settings={s.settings} />
			</div>
		);
	}
	const engine: DecisionModelEngine = s.settings.engine ?? "typesafe-cloud";
	return (
		<div id="v2-dm-panel" className="v2-dm-panel" data-testid="v2-dm-panel">
			<DecisionEngineSwitchRow engine={engine} onChange={h.onSelectEngine} t={t} />
			{engine === "laya-local" ? (
				<LocalLayaFields
					status={s.settings.localLaya}
					resolvedModel={s.settings.resolvedModel}
					busy={s.busy}
					testing={s.testing}
					testResult={s.testResult}
					setSettings={s.setSettings}
					runBusy={s.runBusy}
					onTest={h.onTest}
					t={t}
				/>
			) : (
				<CloudEngineFields s={s} h={h} showKey={showKey} onToggleShow={onToggleShow} t={t} />
			)}
			<UsagePointsRow
				enabled={s.settings.enabled}
				engine={engine}
				points={s.settings.points}
				busy={s.busy}
				onTogglePoint={h.onTogglePoint}
				t={t}
			/>
			<DecisionCorpusCard
				corpusCaptureEnabled={s.settings.corpusCaptureEnabled}
				busy={s.busy}
				onToggleCapture={h.onToggleCorpusCapture}
				t={t}
			/>
		</div>
	);
}

/** Jev 决策模型（默认折叠单行，展开后支持本地 Laya 与云端引擎切换、6 科研决策点开关及语料卡片） */
export function DecisionModelSection({ embedded = false }: { embedded?: boolean } = {}) {
	const t = useT();
	const mobile = useIsMobileLayout();
	const pendingSeq = useJevSettingsFocus((state) => state.pendingSeq);
	const [expanded, setExpanded] = useState(pendingSeq > 0);
	const [showKey, setShowKey] = useState(false);
	const sectionRef = useRef<HTMLDivElement>(null);
	const s = useDecisionModelState();
	const h = useDecisionModelHandlers(s, t, () => setShowKey(false));
	const status = resolveDecisionStatusMeta(s.settings, t);

	useEffect(() => {
		if (pendingSeq <= 0) return;
		setExpanded(true);
		useJevSettingsFocus.getState().ackExpand();
		sectionRef.current?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
	}, [pendingSeq]);

	const content = (
		<>
			<SettingRow
				title={
					<>
						<span>{t(`${DM}.title`)}</span>
						<StatusChip tone={status.tone}>{status.label}</StatusChip>
					</>
				}
				hint={expanded ? t(s.settings.engine === "laya-local" ? `${DM}.hintLocal` : `${DM}.hint`) : undefined}
				testId="v2-dm-enable-row"
				control={
					<DecisionModelCompactControl
						enabled={s.settings.enabled}
						expanded={expanded}
						busy={s.busy}
						mobile={mobile}
						onToggle={h.onToggle}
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
					mobile={mobile}
					onToggleShow={() => setShowKey((prev) => !prev)}
					t={t}
				/>
			)}
		</>
	);

	return (
		<div ref={sectionRef} className={embedded ? "v2-dm-embedded" : undefined} data-testid="v2-dm-section">
			{embedded ? content : <Rows>{content}</Rows>}
		</div>
	);
}
