import type { ProviderInfo, ProviderModelInfo } from "@drone/shared";
import { type ReactNode, useId } from "react";
import type { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { PopupText } from "../blocks/PopupText";
import { Select } from "../primitives";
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
				<Select
					label={t("settings.v2.providers.api")}
					value={form.api}
					options={apiOptions(form.api).map((api) => ({ value: api, label: api }))}
					onChange={(value) => set("api")({ target: { value } })}
				/>
			</Field>
		</>
	);
}

function draftProviderFromForm(form: ProviderForm): ProviderInfo {
	const id = form.id.trim();
	return {
		id,
		name: form.name.trim() || id,
		custom: true,
		configured: false,
		baseUrl: form.baseUrl.trim() || undefined,
		api: form.api,
		models: form.models
			.filter((row) => row.id.trim())
			.map((row) => ({
				id: row.id.trim(),
				name: row.id.trim(),
				reasoning: row.reasoning || undefined,
				contextWindow: row.contextWindow ? Number(row.contextWindow) || undefined : undefined,
				maxTokens: row.maxTokens ? Number(row.maxTokens) || undefined : undefined,
				imageInput: row.imageInput || undefined,
			})),
	};
}

export type Setter = (
	field: "id" | "name" | "baseUrl" | "api" | "apiKey",
) => (e: { target: { value: string } }) => void;

function EndpointAndKeyFields(p: {
	mode: ReturnType<typeof editorMode>;
	form: ProviderForm;
	set: Setter;
	configured: boolean;
	t: T;
}) {
	const baseUrlId = useId();
	const baseUrlHintId = useId();
	const apiKeyId = useId();
	const apiKeyHintId = useId();
	return (
		<>
			{p.mode === "builtin" ? (
				<Field
					id={baseUrlId}
					hintId={baseUrlHintId}
					label="Base URL"
					hint={p.t("settings.v2.providers.baseUrlOfficial")}
				>
					<input
						id={baseUrlId}
						aria-describedby={baseUrlHintId}
						className="v2-set-input"
						value={p.form.baseUrl}
						placeholder={p.t("settings.v2.providers.official")}
						autoCorrect="off"
						autoCapitalize="none"
						spellCheck={false}
						onChange={p.set("baseUrl")}
					/>
				</Field>
			) : (
				<CustomFields form={p.form} set={p.set} locked={p.mode === "custom"} t={p.t} />
			)}
			<Field
				id={apiKeyId}
				hintId={p.configured ? apiKeyHintId : undefined}
				label="API Key"
				hint={p.configured ? p.t("settings.v2.providers.keepKey") : undefined}
			>
				<input
					id={apiKeyId}
					aria-describedby={p.configured ? apiKeyHintId : undefined}
					className="v2-set-input"
					type="password"
					autoComplete="off"
					spellCheck={false}
					value={p.form.apiKey}
					onChange={p.set("apiKey")}
				/>
			</Field>
		</>
	);
}

/** 表单主体：官方支持 OAuth/云认证的先展示一键登录卡，再展示端点+密钥（纯 OAuth 隐藏密钥区）；下方统一由 ProviderModelPicker 管理模型 */
export function EditorForm({
	provider,
	mode,
	form,
	set,
	busy,
	error,
	onLogin,
	onModelsAdded,
	onSynced,
	t,
}: {
	provider: ProviderInfo | null;
	mode: ReturnType<typeof editorMode>;
	form: ProviderForm;
	set: Setter;
	busy: boolean;
	error: string | null;
	onLogin: (provider: ProviderInfo) => void;
	onModelsAdded: (ids: string[]) => void;
	onSynced: (models: ProviderModelInfo[]) => void;
	t: T;
}) {
	const showAuthCard = Boolean(provider && supportsInteractiveLogin(provider));
	const pureOAuth = isPureOAuthProvider(provider);
	const lookupId = (provider?.id ?? form.id).trim();
	const live = useSettingsStore((s) => (lookupId ? s.providers.find((p) => p.id === lookupId) : undefined));
	const pickerProvider = live ?? provider ?? draftProviderFromForm(form);

	return (
		<div className="v2-set-form">
			{provider && showAuthCard && <ProviderAuthCard provider={provider} disabled={busy} onLogin={onLogin} />}
			{showAuthCard && !pureOAuth && (
				<div className="v2-prov-divider" data-testid="v2-provider-divider">
					<span>{t("settings.v2.providers.orApiKeyDivider")}</span>
				</div>
			)}
			{!pureOAuth && (
				<EndpointAndKeyFields
					mode={mode}
					form={form}
					set={set}
					configured={provider?.configured === true}
					t={t}
				/>
			)}
			<ProviderModelPicker
				provider={pickerProvider}
				draft={{ id: form.id, name: form.name, baseUrl: form.baseUrl, apiKey: form.apiKey, api: form.api }}
				persisted={Boolean(live ?? provider)}
				onModelsAdded={onModelsAdded}
				onSynced={onSynced}
			/>
			{error && (
				<div className="v2-set-form-error" role="alert">
					<PopupText text={error} />
				</div>
			)}
		</div>
	);
}
