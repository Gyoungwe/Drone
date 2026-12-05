import type { ProviderInfo } from "@drone/shared";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { ModelRowsEditor } from "../../components/settings/providers/ModelRowsEditor";
import { ProviderVendorIcon } from "../../components/settings/providers/ProviderVendorIcon";
import { EditorialModal, type EditorialModalAction } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { PopupText } from "../blocks/PopupText";
import { askConfirm } from "../confirm-store";
import { ProviderAuthCard, startProviderLoginAndCheck } from "./ProviderAuthSection";
import {
	apiOptions,
	canSave,
	editorMode,
	initialForm,
	isPureOAuthProvider,
	type ProviderForm,
	supportsInteractiveLogin,
	toCustomInput,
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

/** 保存：官方 = 端点覆写（空 = 官方地址）+ 密钥（空 = 不改）；自定义 = 新增 / 更新 models.json */
async function save(provider: ProviderInfo | null, form: ProviderForm): Promise<string> {
	const store = useSettingsStore.getState();
	if (provider && !provider.custom) {
		await store.setProviderBaseUrl(provider.id, form.baseUrl.trim(), form.apiKey.trim() || undefined);
		return provider.id;
	}
	const input = toCustomInput(form);
	await (provider ? store.updateCustom(input) : store.addCustom(input));
	return input.id;
}

/** 危险操作：官方 = 移除已存密钥；自定义 = 删除整个提供商（都先确认） */
async function removeProvider(provider: ProviderInfo, t: T): Promise<boolean> {
	const store = useSettingsStore.getState();
	const custom = provider.custom;
	const ok = await askConfirm({
		title: t(custom ? "settings.v2.providers.deleteTitle" : "settings.v2.providers.removeKeyTitle", {
			name: provider.name,
		}),
		body: t(custom ? "settings.v2.providers.deleteBody" : "settings.v2.providers.removeKeyBody"),
		confirmLabel: t(custom ? "settings.v2.providers.delete" : "settings.v2.providers.removeKey"),
		danger: true,
	});
	if (!ok) return false;
	await (custom ? store.removeCustom(provider.id) : store.removeCredential(provider.id));
	return true;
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

type Setter = (
	field: "id" | "name" | "baseUrl" | "api" | "apiKey",
) => (e: { target: { value: string } }) => void;

/** 表单主体：官方支持 OAuth/云认证的先展示一键登录卡，再展示分隔线与端点+密钥（纯 OAuth 隐藏密钥区）；自定义含 ID/协议/模型列表 */
function EditorForm({
	provider,
	mode,
	form,
	set,
	busy,
	error,
	onLogin,
	onModels,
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
	t: T;
}) {
	const baseUrlId = useId();
	const baseUrlHintId = useId();
	const apiKeyId = useId();
	const apiKeyHintId = useId();
	const showAuthCard = Boolean(provider && supportsInteractiveLogin(provider));
	const pureOAuth = isPureOAuthProvider(provider);
	const configured = provider?.configured === true;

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
			{error && (
				<div className="v2-set-form-error" role="alert">
					<PopupText text={error} />
				</div>
			)}
		</div>
	);
}

function buildEditorActions({
	provider,
	mode,
	form,
	pureOAuth,
	busy,
	t,
	onClose,
	onSubmit,
	onRemove,
}: {
	provider: ProviderInfo | null;
	mode: ReturnType<typeof editorMode>;
	form: ProviderForm;
	pureOAuth: boolean;
	busy: boolean;
	t: T;
	onClose: () => void;
	onSubmit: () => void;
	onRemove: (target: ProviderInfo) => void;
}): EditorialModalAction[] {
	const actions: EditorialModalAction[] = [
		{ label: t("common.cancel"), variant: "secondary", onClick: onClose },
	];
	if (!pureOAuth) {
		actions.push({
			label: t("settings.v2.providers.saveAndTest"),
			variant: "primary",
			type: "submit",
			disabled: busy || !canSave(mode, form),
			onClick: onSubmit,
		});
	}
	if (provider && (provider.custom || provider.configured)) {
		actions.unshift({
			label: t(provider.custom ? "settings.v2.providers.delete" : "settings.v2.providers.removeKey"),
			variant: "destructive",
			disabled: busy,
			onClick: () => onRemove(provider),
		});
	}
	return actions;
}

function editorModalCopy(provider: ProviderInfo | null, mode: ReturnType<typeof editorMode>, t: T) {
	return {
		title: provider
			? t("settings.v2.providers.editTitle", { name: provider.name })
			: t("settings.v2.providers.newTitle"),
		subtitle:
			mode === "builtin"
				? t("settings.v2.providers.builtinEditHint")
				: t("settings.v2.providers.customEditHint"),
		badgeText:
			mode === "builtin" ? t("settings.v2.providers.badgeOfficial") : t("settings.v2.providers.badgeCustom"),
	};
}

function useGuardedTask() {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const mountedRef = useRef(true);
	const busyRef = useRef(false);
	useEffect(
		() => () => {
			mountedRef.current = false;
		},
		[],
	);
	const run = (task: () => Promise<void>) => {
		if (busyRef.current) return;
		busyRef.current = true;
		setBusy(true);
		setError(null);
		void task()
			.catch((e: unknown) => {
				if (mountedRef.current) setError(e instanceof Error ? e.message : String(e));
			})
			.finally(() => {
				busyRef.current = false;
				if (mountedRef.current) setBusy(false);
			});
	};
	return { busy, error, run };
}

/**
 * 编辑提供商（弹窗卡片模板 EditorialModal）：图标 + 官方 / 自定义标签；保存成功回调 onSaved(id) 由调用方触发连通检测。
 * provider = null 表示新增自定义兼容端点。
 */
export function ProviderEditor({
	provider,
	onClose,
	onSaved,
	onStartLogin,
}: {
	provider: ProviderInfo | null;
	onClose: () => void;
	onSaved: (providerId: string) => void;
	onStartLogin?: (provider: ProviderInfo) => void;
}) {
	const t = useT();
	const mode = editorMode(provider);
	const pureOAuth = isPureOAuthProvider(provider);
	const [form, setForm] = useState(() => initialForm(provider));
	const { busy, error, run } = useGuardedTask();
	const set: Setter = (field) => (e) => setForm((f) => ({ ...f, [field]: e.target.value }));
	const submit = () => run(async () => onSaved(await save(provider, form)));
	const handleLogin = (target: ProviderInfo) => {
		if (onStartLogin) return onStartLogin(target);
		onClose();
		void startProviderLoginAndCheck(target).catch((e: unknown) =>
			pushToast("error", "contextMenu.failed", e instanceof Error ? e.message : String(e)),
		);
	};
	const actions = buildEditorActions({
		provider,
		mode,
		form,
		pureOAuth,
		busy,
		t,
		onClose,
		onSubmit: submit,
		onRemove: (target) => run(async () => void ((await removeProvider(target, t)) && onClose())),
	});
	const copy = editorModalCopy(provider, mode, t);
	return (
		<EditorialModal
			open
			size="lg"
			testId="v2-provider-editor"
			onClose={onClose}
			onSubmit={pureOAuth ? undefined : submit}
			{...copy}
			leadingMark={
				<span className="v2-prov-icon">
					<ProviderVendorIcon providerId={form.id || "custom"} name={form.name} baseUrl={form.baseUrl} />
				</span>
			}
			actions={actions}
		>
			<EditorForm
				provider={provider}
				mode={mode}
				form={form}
				set={set}
				busy={busy}
				error={error}
				onLogin={handleLogin}
				onModels={(models) => setForm((f) => ({ ...f, models }))}
				t={t}
			/>
		</EditorialModal>
	);
}
