import type { ProviderInfo } from "@drone/shared";
import { type ReactNode, useState } from "react";
import { ModelRowsEditor } from "../../components/settings/providers/ModelRowsEditor";
import { ProviderVendorIcon } from "../../components/settings/providers/ProviderVendorIcon";
import { EditorialModal, type EditorialModalAction } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { PopupText } from "../blocks/PopupText";
import { askConfirm } from "../confirm-store";
import {
	apiOptions,
	canSave,
	editorMode,
	initialForm,
	type ProviderForm,
	toCustomInput,
} from "./provider-editor";

type T = ReturnType<typeof useT>;

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
	return (
		// biome-ignore lint/a11y/noLabelWithoutControl: the control is passed as children and wrapped by this label
		<label className="v2-set-field">
			<span className="v2-set-field-label">{label}</span>
			{children}
			{hint && <span className="v2-set-field-hint">{hint}</span>}
		</label>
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
	return (
		<>
			<div className="v2-set-field-grid">
				<Field label="ID" hint={locked ? t("settings.v2.providers.idLocked") : undefined}>
					<input className="v2-set-input" value={form.id} disabled={locked} onChange={set("id")} />
				</Field>
				<Field label={t("settings.v2.providers.displayName")}>
					<input
						className="v2-set-field-text"
						value={form.name}
						placeholder={form.id}
						onChange={set("name")}
					/>
				</Field>
			</div>
			<Field label="Base URL">
				<input
					className="v2-set-input"
					value={form.baseUrl}
					placeholder="https://…/v1"
					onChange={set("baseUrl")}
				/>
			</Field>
			<Field label={t("settings.v2.providers.api")}>
				<select className="v2-set-select" value={form.api} onChange={set("api")}>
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

/** 表单主体：官方只有端点 + 密钥；自定义多 ID / 显示名 / 协议 / 模型列表；保存错误留在弹窗里 */
function EditorForm({
	mode,
	form,
	set,
	configured,
	error,
	onModels,
	t,
}: {
	mode: ReturnType<typeof editorMode>;
	form: ProviderForm;
	set: Setter;
	configured: boolean;
	error: string | null;
	onModels: (models: ProviderForm["models"]) => void;
	t: T;
}) {
	return (
		<div className="v2-set-form">
			{mode === "builtin" ? (
				<Field label="Base URL" hint={t("settings.v2.providers.baseUrlOfficial")}>
					<input
						className="v2-set-input"
						value={form.baseUrl}
						placeholder={t("settings.v2.providers.official")}
						onChange={set("baseUrl")}
					/>
				</Field>
			) : (
				<CustomFields form={form} set={set} locked={mode === "custom"} t={t} />
			)}
			<Field label="API Key" hint={configured ? t("settings.v2.providers.keepKey") : undefined}>
				<input className="v2-set-input" type="password" value={form.apiKey} onChange={set("apiKey")} />
			</Field>
			{mode !== "builtin" && (
				<div className="v2-set-field">
					<span className="v2-set-field-label">{t("settings.v2.providers.models")}</span>
					<ModelRowsEditor rows={form.models} onChange={onModels} />
				</div>
			)}
			{error && (
				<div className="v2-set-form-error" role="alert">
					<PopupText text={error} />
				</div>
			)}
		</div>
	);
}

/**
 * 编辑提供商（弹窗卡片模板 EditorialModal）：图标 + 官方 / 自定义标签；保存成功回调 onSaved(id) 由调用方触发连通检测。
 * provider = null 表示新增自定义兼容端点。
 */
export function ProviderEditor({
	provider,
	onClose,
	onSaved,
}: {
	provider: ProviderInfo | null;
	onClose: () => void;
	onSaved: (providerId: string) => void;
}) {
	const t = useT();
	const mode = editorMode(provider);
	const [form, setForm] = useState(() => initialForm(provider));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const set: Setter = (field) => (e) => setForm((f) => ({ ...f, [field]: e.target.value }));
	const run = (task: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		void task()
			.catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
			.finally(() => setBusy(false));
	};
	const submit = () => run(async () => onSaved(await save(provider, form)));
	const actions: EditorialModalAction[] = [
		{ label: t("common.cancel"), variant: "secondary", onClick: onClose },
		{
			label: t("settings.v2.providers.saveAndTest"),
			variant: "primary",
			type: "submit",
			disabled: busy || !canSave(mode, form),
			onClick: submit,
		},
	];
	if (provider && (provider.custom || provider.configured))
		actions.unshift({
			label: t(provider.custom ? "settings.v2.providers.delete" : "settings.v2.providers.removeKey"),
			variant: "destructive",
			disabled: busy,
			onClick: () => run(async () => void ((await removeProvider(provider, t)) && onClose())),
		});
	return (
		<EditorialModal
			open
			size="lg"
			testId="v2-provider-editor"
			onClose={onClose}
			onSubmit={submit}
			title={
				provider
					? t("settings.v2.providers.editTitle", { name: provider.name })
					: t("settings.v2.providers.newTitle")
			}
			subtitle={
				mode === "builtin"
					? t("settings.v2.providers.builtinEditHint")
					: t("settings.v2.providers.customEditHint")
			}
			badgeText={
				mode === "builtin" ? t("settings.v2.providers.badgeOfficial") : t("settings.v2.providers.badgeCustom")
			}
			leadingMark={
				<span className="v2-prov-icon">
					<ProviderVendorIcon providerId={form.id || "custom"} name={form.name} baseUrl={form.baseUrl} />
				</span>
			}
			actions={actions}
		>
			<EditorForm
				mode={mode}
				form={form}
				set={set}
				configured={provider?.configured === true}
				error={error}
				onModels={(models) => setForm((f) => ({ ...f, models }))}
				t={t}
			/>
		</EditorialModal>
	);
}
