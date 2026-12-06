import type { DecisionModelConnectionResult } from "@drone/shared";
import type { useT } from "../../i18n";
import {
	DEFAULT_DECISION_SETTINGS,
	type DecisionFormState,
	decisionReasonLabel,
} from "./decision-model-form";
import { SettingRow, StatusChip, StreamBar } from "./parts";

type T = ReturnType<typeof useT>;
const DM = "settings.v2.modelPicker.decisionModel" as const;

function ConnectionBanner({
	testing,
	result,
	t,
}: {
	testing: boolean;
	result: DecisionModelConnectionResult | null;
	t: T;
}) {
	if (testing) {
		return (
			<>
				<div className="v2-set-row-hint">{t(`${DM}.testing`)}</div>
				<StreamBar active />
			</>
		);
	}
	if (!result) return null;
	if (result.ok) {
		return (
			<div className="v2-prov-result is-ok" role="status" data-testid="v2-dm-test-ok">
				<span className="v2-prov-result-dot" aria-hidden="true" />
				<span>{t(`${DM}.testOk`, { ms: result.latencyMs })}</span>
			</div>
		);
	}
	return (
		<div className="v2-prov-result is-fail" role="alert" data-testid="v2-dm-test-fail">
			<span className="v2-prov-result-dot" aria-hidden="true" />
			<span>{t(`${DM}.testFail`, { reason: decisionReasonLabel(result.reason, t) })}</span>
		</div>
	);
}

export function ApiKeyRow(p: {
	apiKeySet: boolean;
	apiKeyInput: string;
	showKey: boolean;
	busy: boolean;
	onInput: (value: string) => void;
	onToggleShow: () => void;
	onSaveKey: () => void;
	onClearKey: () => void;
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
						disabled={p.busy}
						onClick={p.onClearKey}
					>
						{t(`${DM}.clearKey`)}
					</button>
				)}
			</div>
		</SettingRow>
	);
}

export function EndpointFieldsRow(p: {
	form: DecisionFormState;
	busy: boolean;
	testing: boolean;
	error: string | null;
	testResult: DecisionModelConnectionResult | null;
	onChange: (patch: Partial<DecisionFormState>) => void;
	onResetUrl: () => void;
	onSaveConfig: () => void;
	onTest: () => void;
	t: T;
}) {
	const { t, form, busy } = p;
	return (
		<SettingRow title={t(`${DM}.endpointTitle`)} hint={t(`${DM}.endpointHint`)} testId="v2-dm-endpoint-row">
			<div className="v2-dm-fields">
				<div className="v2-set-field">
					<div className="v2-dm-label-row">
						<label className="v2-set-field-label" htmlFor="v2-dm-base-url">
							{t(`${DM}.baseUrl`)}
						</label>
						{form.baseUrl.trim() !== DEFAULT_DECISION_SETTINGS.baseUrl && (
							<button type="button" className="v2-dm-link" disabled={busy} onClick={p.onResetUrl}>
								{t(`${DM}.resetDefaultUrl`)}
							</button>
						)}
					</div>
					<input
						id="v2-dm-base-url"
						type="url"
						className="v2-set-input"
						data-testid="v2-dm-base-url"
						value={form.baseUrl}
						disabled={busy}
						onChange={(e) => p.onChange({ baseUrl: e.target.value })}
					/>
				</div>
				<div className="v2-set-field-grid">
					<div className="v2-set-field">
						<label className="v2-set-field-label" htmlFor="v2-dm-model">
							{t(`${DM}.model`)}
						</label>
						<input
							id="v2-dm-model"
							type="text"
							className="v2-set-input"
							data-testid="v2-dm-model"
							value={form.model}
							disabled={busy}
							onChange={(e) => p.onChange({ model: e.target.value })}
						/>
					</div>
					<div className="v2-set-field">
						<label className="v2-set-field-label" htmlFor="v2-dm-timeout">
							{t(`${DM}.timeoutMs`)}
						</label>
						<input
							id="v2-dm-timeout"
							type="number"
							min={100}
							max={10000}
							step={100}
							className="v2-set-input"
							data-testid="v2-dm-timeout"
							value={form.timeoutText}
							disabled={busy}
							onChange={(e) => p.onChange({ timeoutText: e.target.value })}
						/>
					</div>
				</div>
			</div>
			{p.error && (
				<div className="v2-set-form-error" role="alert">
					{p.error}
				</div>
			)}
			<div className="v2-dm-actions">
				<button
					type="button"
					className="v2-set-btn"
					data-testid="v2-dm-save-config"
					disabled={busy}
					onClick={p.onSaveConfig}
				>
					{t(`${DM}.saveConfig`)}
				</button>
				<button
					type="button"
					className="v2-set-btn"
					data-testid="v2-dm-test-btn"
					disabled={busy || p.testing}
					onClick={p.onTest}
				>
					{t(`${DM}.testConnection`)}
				</button>
			</div>
			<ConnectionBanner testing={p.testing} result={p.testResult} t={t} />
		</SettingRow>
	);
}
