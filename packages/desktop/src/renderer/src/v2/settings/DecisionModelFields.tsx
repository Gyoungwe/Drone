import type { DecisionModelConnectionResult, DecisionPointKey, DecisionPointsConfig } from "@drone/shared";
import type { useT } from "../../i18n";
import { decisionReasonLabel, JEV_LATEST_ALIAS } from "./decision-model-form";
import { SettingRow, StatusChip, StreamBar } from "./parts";

type T = ReturnType<typeof useT>;
const DM = "settings.v2.modelPicker.decisionModel" as const;

const USAGE_POINTS: ReadonlyArray<{
	key: DecisionPointKey;
	titleKey: `${typeof DM}.usage${1 | 2 | 3}Title`;
	descKey: `${typeof DM}.usage${1 | 2 | 3}Desc`;
}> = [
	{ key: "catalogClassify", titleKey: `${DM}.usage1Title`, descKey: `${DM}.usage1Desc` },
	{ key: "turnRouting", titleKey: `${DM}.usage2Title`, descKey: `${DM}.usage2Desc` },
	{ key: "routineScreening", titleKey: `${DM}.usage3Title`, descKey: `${DM}.usage3Desc` },
];

export function ConnectionBanner({
	testing,
	result,
	resolvedModel,
	t,
}: {
	testing: boolean;
	result: DecisionModelConnectionResult | null;
	resolvedModel?: string;
	t: T;
}) {
	if (testing) {
		return (
			<>
				<div className="v2-set-row-hint" role="status">
					{t(`${DM}.testing`)}
				</div>
				<StreamBar active />
			</>
		);
	}
	if (!result) return null;
	const state = t(result.enabled ? `${DM}.stateEnabled` : `${DM}.stateDisabled`);
	if (result.ok) {
		return (
			<div className="v2-prov-result is-ok" role="status" data-testid="v2-dm-test-ok">
				<span className="v2-prov-result-dot" aria-hidden="true" />
				<span>
					{t(`${DM}.testOk`, {
						state,
						model: result.model ?? resolvedModel ?? JEV_LATEST_ALIAS,
						ms: result.latencyMs,
					})}
				</span>
			</div>
		);
	}
	return (
		<div className="v2-prov-result is-fail" role="alert" data-testid="v2-dm-test-fail">
			<span className="v2-prov-result-dot" aria-hidden="true" />
			<span>{t(`${DM}.testFail`, { state, reason: decisionReasonLabel(result.reason, t) })}</span>
		</div>
	);
}

export function ApiKeyRow(p: {
	apiKeySet: boolean;
	resolvedModel?: string;
	apiKeyInput: string;
	showKey: boolean;
	busy: boolean;
	testing: boolean;
	testResult: DecisionModelConnectionResult | null;
	onInput: (value: string) => void;
	onToggleShow: () => void;
	onSaveKey: () => void;
	onClearKey: () => void;
	onTest: () => void;
	t: T;
}) {
	const { t } = p;
	return (
		<SettingRow title={t(`${DM}.apiKeyTitle`)} testId="v2-dm-key-row">
			<div className={`v2-dm-key-badge${p.apiKeySet ? " is-saved" : ""}`} data-testid="v2-dm-key-status">
				<StatusChip tone={p.apiKeySet ? "ok" : "idle"}>
					{t(p.apiKeySet ? `${DM}.apiKeySaved` : `${DM}.apiKeyMissing`)}
				</StatusChip>
			</div>
			<div className="v2-dm-key-row">
				<div className="v2-dm-key-field">
					<input
						type={p.showKey ? "text" : "password"}
						className="v2-set-input"
						aria-label={t(`${DM}.apiKeyTitle`)}
						data-testid="v2-dm-key-input"
						autoComplete="off"
						value={p.apiKeyInput}
						disabled={p.busy}
						placeholder={t(p.apiKeySet ? `${DM}.apiKeyPlaceholderSaved` : `${DM}.apiKeyPlaceholderEmpty`)}
						onChange={(e) => p.onInput(e.target.value)}
					/>
					<button type="button" className="v2-dm-key-toggle" onClick={p.onToggleShow} disabled={p.busy}>
						{t(p.showKey ? `${DM}.hideKey` : `${DM}.showKey`)}
					</button>
				</div>
				<button
					type="button"
					className="v2-set-btn is-primary"
					data-testid="v2-dm-save-key"
					disabled={p.busy || !p.apiKeyInput.trim()}
					onClick={p.onSaveKey}
				>
					{t(`${DM}.saveKey`)}
				</button>
				{p.apiKeySet && (
					<button
						type="button"
						className="v2-set-btn"
						data-testid="v2-dm-clear-key"
						disabled={p.busy || p.testing}
						onClick={p.onClearKey}
					>
						{t(`${DM}.clearKey`)}
					</button>
				)}
				<button
					type="button"
					className="v2-set-btn"
					data-testid="v2-dm-test-btn"
					disabled={p.busy || p.testing}
					onClick={p.onTest}
				>
					{t(`${DM}.testConnection`)}
				</button>
			</div>
			<ConnectionBanner testing={p.testing} result={p.testResult} resolvedModel={p.resolvedModel} t={t} />
		</SettingRow>
	);
}

export function UsagePointsRow({
	enabled,
	points,
	busy,
	onTogglePoint,
	t,
}: {
	enabled: boolean;
	points: DecisionPointsConfig;
	busy: boolean;
	onTogglePoint: (key: DecisionPointKey) => void;
	t: T;
}) {
	return (
		<SettingRow
			title={
				<>
					<span>{t(`${DM}.usageTitle`)}</span>
					{!enabled && (
						<span className="v2-dm-master-off-note" data-testid="v2-dm-points-inactive-note">
							{t(`${DM}.pointsMasterOffNote`)}
						</span>
					)}
				</>
			}
			testId="v2-dm-usage-points"
		>
			<ol className={`v2-dm-usage-list${enabled ? "" : " is-master-off"}`}>
				{USAGE_POINTS.map((item, idx) => {
					const checked = points[item.key];
					return (
						<li key={item.key} className="v2-dm-usage-item">
							<span className="v2-dm-usage-index" aria-hidden="true">
								{idx + 1}.
							</span>
							<div className="v2-dm-usage-copy">
								<div className="v2-dm-usage-title">{t(item.titleKey)}</div>
								<div className="v2-dm-usage-desc">{t(item.descKey)}</div>
							</div>
							<button
								type="button"
								role="switch"
								aria-checked={checked}
								aria-label={t(item.titleKey)}
								data-testid={`v2-dm-point-${item.key}`}
								className={`v2-dm-switch${checked ? " is-on" : ""}`}
								disabled={busy}
								onClick={() => onTogglePoint(item.key)}
							>
								<span className="v2-dm-switch-thumb" aria-hidden="true" />
							</button>
						</li>
					);
				})}
			</ol>
			<p className="v2-dm-privacy-note">{t(`${DM}.privacyNote`)}</p>
		</SettingRow>
	);
}
