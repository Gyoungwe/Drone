import type { ProviderInfo } from "@drone/shared";
import { type ReactNode, useId } from "react";
import { ModelRowsEditor } from "../../components/settings/providers/ModelRowsEditor";
import type { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { PopupText } from "../blocks/PopupText";
import { ProviderAuthCard } from "./ProviderAuthSection";
import { ProviderModelPicker } from "./ProviderModelPicker";
import {
	apiOptions,
	type editorMode,
	isPureOAuthProvider,
	type ProviderForm,
	supportsInteractiveLogin,
} from "./provider-editor";

type T = ReturnType<typeof useT>;

function Field({
	id,
	hintId,
	label,
	hint,
	children,
}: {
	id: string;
	hintId?: string;
	label: string;
	hint?: string;
	children: ReactNode;
}) {
	return (
		<div className="v2-set-field">
			<label className="v2-set-field-label" htmlFor={id}>
				{label}
			</label>
			{children}
			{hint && (
				<span id={hintId} className="v2-set-field-hint">
					{hint}
				</span>
			)}
		</div>
	);
}

function CustomFields({ form, set, locked, t }: { form: ProviderForm; set: Setter; locked: boolean; t: T }) {
	const idInput = useId();
	const idHint = useId();
	const nameInput = useId();
	const urlInput = useId();
	const apiInput = useId();
	return (
		<>
			<div className="v2-set-field-grid">
				<Field
					id={idInput}
					hintId={locked ? idHint : undefined}
					label="ID"
					hint={locked ? t("settings.v2.providers.idLocked") : undefined}
				>
					<input
						id={idInput}
						aria-describedby={locked ? idHint : undefined}
						className="v2-set-input"
						autoCorrect="off"
						autoCapitalize="none"
						spellCheck={false}
						value={form.id}
						disabled={locked}
						onChange={set("id")}
					/>
				</Field>
				<Field id={nameInput} label={t("settings.v2.providers.displayName")}>
					<input
						id={nameInput}
						className="v2-set-field-text"
						value={form.name}
						placeholder={form.id}
						onChange={set("name")}
					/>
				</Field>
			</div>
			<Field id={urlInput} label="Base URL">
				<input
					id={urlInput}
					className="v2-set-input"
					autoCorrect="off"
					autoCapitalize="none"
					spellCheck={false}
					value={form.baseUrl}
					placeholder="https://…/v1"
					onChange={set("baseUrl")}
				/>
			</Field>
			<Field id={apiInput} label={t("settings.v2.providers.api")}>
				<select id={apiInput} className="v2-set-select" value={form.api} onChange={set("api")}>
					{apiOptions(form.api).map((api) => (
						<option key={api} value={api}>
							{api}
						</option>
					))}
				</select>
			</Field>
		</>
	);
}

export type Setter = (
	field: "id" | "name" | "baseUrl" | "api" | "apiKey",
) => (e: { target: { value: string } }) => void;

/** 表单主体：官方支持 OAuth/云认证的先展示一键登录卡，再展示分隔线与端点+密钥（纯 OAuth 隐藏密钥区）；自定义含 ID/协议/模型列表 */
export function EditorForm({
	provider,
	mode,
	form,
	set,
	busy,
	error,
	onLogin,
	onModels,
	onModelsAdded,
	t,
}: {
	provider: ProviderInfo | null;
	mode: ReturnType<typeof editorMode>;
	form: ProviderForm;
	set: Setter;
	busy: boolean;
	error: string | null;
	onLogin: (provider: ProviderInfo) => void;
	onModels: (models: ProviderForm["models"]) => void;
	onModelsAdded: (ids: string[]) => void;
	t: T;
}) {
	const baseUrlId = useId();
	const baseUrlHintId = useId();
	const apiKeyId = useId();
	const apiKeyHintId = useId();
	const showAuthCard = Boolean(provider && supportsInteractiveLogin(provider));
	const pureOAuth = isPureOAuthProvider(provider);
	const configured = provider?.configured === true;
	// 模型胶囊读 store 里的最新 provider（覆写 / 追加模型后即时刷新），弹窗打开时的快照只作回退
	const live = useSettingsStore((s) =>
		provider ? s.providers.find((p) => p.id === provider.id) : undefined,
	);

	return (
		<div className="v2-set-form">
			{provider && showAuthCard && <ProviderAuthCard provider={provider} disabled={busy} onLogin={onLogin} />}
			{showAuthCard && !pureOAuth && (
				<div className="v2-prov-divider" data-testid="v2-provider-divider">
					<span>{t("settings.v2.providers.orApiKeyDivider")}</span>
				</div>
			)}
			{!pureOAuth && (
				<>
					{mode === "builtin" ? (
						<Field
							id={baseUrlId}
							hintId={baseUrlHintId}
							label="Base URL"
							hint={t("settings.v2.providers.baseUrlOfficial")}
						>
							<input
								id={baseUrlId}
								aria-describedby={baseUrlHintId}
								className="v2-set-input"
								value={form.baseUrl}
								placeholder={t("settings.v2.providers.official")}
								autoCorrect="off"
								autoCapitalize="none"
								spellCheck={false}
								onChange={set("baseUrl")}
							/>
						</Field>
					) : (
						<CustomFields form={form} set={set} locked={mode === "custom"} t={t} />
					)}
					<Field
						id={apiKeyId}
						hintId={configured ? apiKeyHintId : undefined}
						label="API Key"
						hint={configured ? t("settings.v2.providers.keepKey") : undefined}
					>
						<input
							id={apiKeyId}
							aria-describedby={configured ? apiKeyHintId : undefined}
							className="v2-set-input"
							type="password"
							autoComplete="off"
							spellCheck={false}
							value={form.apiKey}
							onChange={set("apiKey")}
						/>
					</Field>
					{mode !== "builtin" && (
						<div className="v2-set-field">
							<span className="v2-set-field-label">{t("settings.v2.providers.models")}</span>
							<ModelRowsEditor rows={form.models} onChange={onModels} />
						</div>
					)}
				</>
			)}
			{provider && <ProviderModelPicker provider={live ?? provider} onModelsAdded={onModelsAdded} />}
			{error && (
				<div className="v2-set-form-error" role="alert">
					<PopupText text={error} />
				</div>
			)}
		</div>
	);
}
