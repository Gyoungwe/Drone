import type { DecisionModelEngine } from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { MobileDecisionEngineCard } from "../mobile/MobileDecisionCard";
import { useIsMobileLayout } from "../mobile/use-mobile-layout";
import { Switch, V2Button } from "../primitives";
import { DecisionCorpusCard } from "./DecisionCorpusCard";
import { ApiKeyRow, AvailableModelsRow, ConnectionBanner, UsagePointsRow } from "./DecisionModelFields";
import { useJevSettingsFocus } from "./jev-focus-store";
import { DecisionEngineSwitchRow, LocalLayaFields, resolveDecisionStatusMeta } from "./LocalLayaFields";
import { Rows, SettingRow, StatusChip } from "./parts";
import {
	type DecisionModelState,
	useDecisionModelHandlers,
	useDecisionModelState,
} from "./use-decision-model";

type T = ReturnType<typeof useT>;
const DM = "settings.v2.modelPicker.decisionModel" as const;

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
	s: DecisionModelState;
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
	s: DecisionModelState;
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
			<DecisionEngineSwitchRow
				engine={engine}
				disabled={s.busy || s.installing}
				onChange={h.onSelectEngine}
				t={t}
			/>
			{engine === "laya-local" ? (
				<LocalLayaFields
					status={s.settings.localLaya}
					resolvedModel={s.settings.resolvedModel}
					busy={s.busy}
					installing={s.installing}
					testing={s.testing}
					testResult={s.testResult}
					setSettings={s.setSettings}
					runBusy={s.runBusy}
					runInstall={s.runInstall}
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
