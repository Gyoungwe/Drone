import type { ProviderInfo, ProviderModelInfo } from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import { modelsToRows } from "../../components/settings/providers/model-rows";
import { ProviderVendorIcon } from "../../components/settings/providers/ProviderVendorIcon";
import { EditorialModal, type EditorialModalAction } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { providerDisplayName } from "../../i18n/provider-labels";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { startProviderLoginAndCheck } from "./ProviderAuthSection";
import { EditorForm, type Setter } from "./ProviderEditorForm";
import {
	appendModelRows,
	canSave,
	editorMode,
	initialForm,
	isPureOAuthProvider,
	type ProviderForm,
	toCustomInput,
} from "./provider-editor";

type T = ReturnType<typeof useT>;

/** 保存：官方 = 端点覆写（空 = 官方地址）+ 密钥（空 = 不改）；自定义 = 新增 / 更新 models.json */
async function save(provider: ProviderInfo | null, form: ProviderForm): Promise<string> {
	const store = useSettingsStore.getState();
	if (provider && !provider.custom) {
		await store.setProviderBaseUrl(provider.id, form.baseUrl.trim(), form.apiKey.trim() || undefined);
		return provider.id;
	}
	const input = toCustomInput(form);
	const alreadyPersisted = Boolean(provider) || store.providers.some((p) => p.id === input.id && p.custom);
	await (alreadyPersisted ? store.updateCustom(input) : store.addCustom(input));
	return input.id;
}

/** 危险操作：官方 = 移除已存密钥；自定义 = 删除整个提供商（都先确认） */
async function removeProvider(provider: ProviderInfo, t: T): Promise<boolean> {
	const store = useSettingsStore.getState();
	const custom = provider.custom;
	const ok = await askConfirm({
		title: t(custom ? "settings.v2.providers.deleteTitle" : "settings.v2.providers.removeKeyTitle", {
			name: providerDisplayName(provider.id, provider.name, t),
		}),
		body: t(custom ? "settings.v2.providers.deleteBody" : "settings.v2.providers.removeKeyBody"),
		confirmLabel: t(custom ? "settings.v2.providers.delete" : "settings.v2.providers.removeKey"),
		danger: true,
	});
	if (!ok) return false;
	await (custom ? store.removeCustom(provider.id) : store.removeCredential(provider.id));
	return true;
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
			? t("settings.v2.providers.editTitle", { name: providerDisplayName(provider.id, provider.name, t) })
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
				onModelsAdded={(ids) => setForm((f) => ({ ...f, models: appendModelRows(f.models, ids) }))}
				onSynced={(models: ProviderModelInfo[]) =>
					setForm((f) => ({
						...f,
						models: modelsToRows(
							models.map((m) => ({
								id: m.id,
								name: m.name !== m.id ? m.name : undefined,
								reasoning: m.reasoning,
								contextWindow: m.contextWindow,
								maxTokens: m.maxTokens,
								imageInput: m.imageInput,
							})),
						),
					}))
				}
				t={t}
			/>
		</EditorialModal>
	);
}
