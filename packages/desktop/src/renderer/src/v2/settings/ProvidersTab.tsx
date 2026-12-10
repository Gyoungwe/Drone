import type { ProviderInfo } from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { getPi } from "../../api";
import { LoginDialog } from "../../components/settings/providers/LoginDialog";
import { useT } from "../../i18n";
import { providerDisplayName } from "../../i18n/provider-labels";
import { useSessionsStore } from "../../stores/sessions";
import { checkProvider, useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { useTranslationModelStore } from "../literature/translation-model-store";
import { DecisionModelSection } from "./DecisionModelSection";
import {
	loadDefaultModel,
	loadSearchModel,
	loadSummaryModel,
	type ModelRef,
	parseRef,
	refKey,
	setDefaultModel,
	setSearchModel,
	setSummaryModel,
} from "./default-models";
import { OAuthQuickBar, startProviderLoginAndCheck } from "./ProviderAuthSection";
import { ProviderEditor } from "./ProviderEditor";
import { ProviderRow } from "./ProviderRow";
import { GroupLabel, PanelHeader, Rows, Select, SettingRow } from "./parts";
import { sortLoginProviders, supportsInteractiveLogin } from "./provider-editor";
import "./providers-tab.css";

type T = ReturnType<typeof useT>;
const SEARCH_DEFAULT = "__search_default__";
const SUMMARY_FOLLOW = "__summary_follow__";
const TRANSLATION_AUTO = "__translation_auto__";

const fail = (error: unknown) =>
	pushToast("error", "contextMenu.failed", error instanceof Error ? error.message : String(error));

/** 可选模型：已配置凭证的提供商下的模型，按「提供商 · 模型」显示 */
function useModelOptions() {
	const models = useSessionsStore((s) => s.models);
	return useMemo(
		() =>
			models
				.filter((m) => m.authed)
				.map((m) => ({ value: `${m.provider}/${m.id}`, label: `${m.providerName} · ${m.label}` })),
		[models],
	);
}

function SearchModelRow({ t, options }: { t: T; options: Array<{ value: string; label: string }> }) {
	const [search, setSearch] = useState("");
	useEffect(() => {
		void loadSearchModel().then(setSearch).catch(fail);
	}, []);
	const searchUnavailable = Boolean(search && !options.some((option) => option.value === search));
	const searchOptions = useMemo(
		() => [{ value: SEARCH_DEFAULT, label: t("settings.v2.providers.searchDefault") }, ...options],
		[options, t],
	);
	return (
		<SettingRow
			title={t("settings.v2.providers.search")}
			hint={t("settings.v2.providers.searchHint")}
			control={
				<Select
					label={t("settings.v2.providers.search")}
					disabled={options.length === 0 && !search}
					value={searchUnavailable ? "" : search || SEARCH_DEFAULT}
					placeholder={
						searchUnavailable ? t("settings.v2.providers.modelDisabled", { model: search }) : undefined
					}
					options={searchOptions}
					onChange={(value) =>
						void setSearchModel(value === SEARCH_DEFAULT ? null : parseRef(value))
							.then((saved) => {
								setSearch(saved);
								pushToast("info", "settings.v2.saved", t("settings.v2.providers.search"));
							})
							.catch(fail)
					}
				/>
			}
		/>
	);
}

function TranslationModelRow({ t, options }: { t: T; options: Array<{ value: string; label: string }> }) {
	const translation = useTranslationModelStore((s) => s.modelRef);
	const loaded = useTranslationModelStore((s) => s.loaded);
	useEffect(() => {
		if (!loaded) void useTranslationModelStore.getState().load().catch(fail);
	}, [loaded]);
	const translationUnavailable = Boolean(
		translation && !options.some((option) => option.value === translation),
	);
	const translationOptions = useMemo(
		() => [{ value: TRANSLATION_AUTO, label: t("settings.v2.providers.translationAuto") }, ...options],
		[options, t],
	);
	return (
		<SettingRow
			title={t("settings.v2.providers.translation")}
			hint={t("settings.v2.providers.translationHint")}
			control={
				<Select
					label={t("settings.v2.providers.translation")}
					disabled={options.length === 0 && !translation}
					value={translationUnavailable ? "" : translation || TRANSLATION_AUTO}
					placeholder={
						translationUnavailable
							? t("settings.v2.providers.modelDisabled", { model: translation })
							: undefined
					}
					options={translationOptions}
					onChange={(value) =>
						void useTranslationModelStore
							.getState()
							.set(value === TRANSLATION_AUTO ? null : value || null)
							.then(() => pushToast("info", "settings.v2.saved", t("settings.v2.providers.translation")))
							.catch(fail)
					}
				/>
			}
		/>
	);
}

function DefaultModelRows({ t }: { t: T }) {
	const options = useModelOptions();
	const [summary, setSummary] = useState("");
	const summaryUnavailable = Boolean(summary && !options.some((option) => option.value === summary));
	// 没存过默认时，显示会话 store 实际选用的模型（首页输入框上那个）
	const effective = useSessionsStore((s) => s.currentModel);
	const [primary, setPrimary] = useState<ModelRef | null>(null);
	useEffect(() => {
		void loadDefaultModel().then(setPrimary).catch(fail);
		void loadSummaryModel().then(setSummary).catch(fail);
	}, []);
	const empty = options.length === 0;
	const primaryRef = primary ?? effective;
	const primaryValue = refKey(primaryRef);
	const primaryUnavailable = Boolean(
		primaryValue && !options.some((option) => option.value === primaryValue),
	);
	return (
		<Rows>
			<SettingRow
				title={t("settings.v2.providers.primary")}
				hint={empty ? t("settings.v2.providers.noModels") : t("settings.v2.providers.primaryHint")}
				control={
					<Select
						className="v2-providers-model-select"
						label={t("settings.v2.providers.primary")}
						disabled={empty}
						value={primaryUnavailable ? "" : primaryValue}
						placeholder={
							primaryUnavailable
								? t("settings.v2.providers.modelDisabled", { model: primaryValue })
								: empty
									? t("settings.v2.providers.configureFirst")
									: undefined
						}
						options={
							empty || primaryUnavailable || primaryValue ? options : [{ value: "", label: "—" }, ...options]
						}
						onChange={(value) => {
							const ref = parseRef(value);
							if (!ref) return;
							setPrimary(ref);
							void setDefaultModel(ref)
								.then(() => pushToast("info", "settings.v2.saved", t("settings.v2.providers.primary")))
								.catch(fail);
						}}
					/>
				}
			/>
			<SettingRow
				title={t("settings.v2.providers.summary")}
				hint={t("settings.v2.providers.summaryHint")}
				control={
					<Select
						label={t("settings.v2.providers.summary")}
						disabled={empty}
						value={summaryUnavailable ? "" : summary || SUMMARY_FOLLOW}
						placeholder={
							summaryUnavailable ? t("settings.v2.providers.modelDisabled", { model: summary }) : undefined
						}
						options={[{ value: SUMMARY_FOLLOW, label: t("settings.v2.providers.followSession") }, ...options]}
						onChange={(value) =>
							void setSummaryModel(value === SUMMARY_FOLLOW ? null : parseRef(value))
								.then((saved) => {
									setSummary(saved);
									pushToast("info", "settings.v2.saved", t("settings.v2.providers.summary"));
								})
								.catch(fail)
						}
					/>
				}
			/>
			<SearchModelRow t={t} options={options} />
			<TranslationModelRow t={t} options={options} />
			<DecisionModelSection embedded />
		</Rows>
	);
}

const NEW_CUSTOM = "__custom__";
type Editing = { provider: ProviderInfo | null } | null;

/**
 * 列表：已配置 / 自定义的提供商常驻；未配置的官方 OAuth / 云认证提供商以快捷胶囊栏置顶一键登录；
 * 「添加提供商…」按官方账号登录与 API 密钥分组，打开编辑弹窗。保存或登录成功即自动检测连通。
 */
function ProviderList({ t }: { t: T }) {
	const providers = useSettingsStore((s) => s.providers);
	const [editing, setEditing] = useState<Editing>(null);
	const shown = providers.filter((p) => p.configured || p.custom);
	const rest = providers.filter((p) => !shown.includes(p));
	const restLogin = useMemo(() => sortLoginProviders(rest.filter(supportsInteractiveLogin)), [rest]);
	const restApiKey = useMemo(() => rest.filter((p) => !supportsInteractiveLogin(p)), [rest]);
	const edit = (provider: ProviderInfo | null) => setEditing({ provider });
	const startLogin = (provider: ProviderInfo) => {
		setEditing(null);
		void startProviderLoginAndCheck(provider).catch(fail);
	};
	return (
		<>
			<Rows>
				{shown.map((p) => (
					<ProviderRow key={p.id} provider={p} onEdit={edit} />
				))}
			</Rows>
			<OAuthQuickBar providers={restLogin} onLogin={startLogin} />
			<div className="v2-set-add">
				<select
					className="v2-set-select"
					aria-label={t("settings.v2.providers.add")}
					value=""
					onChange={(e) => {
						const id = e.target.value;
						if (id === NEW_CUSTOM) edit(null);
						else if (id) edit(rest.find((p) => p.id === id) ?? null);
					}}
				>
					<option value="">{t("settings.v2.providers.add")}</option>
					<option value={NEW_CUSTOM}>{t("settings.v2.providers.addCustom")}</option>
					{restLogin.length > 0 && (
						<optgroup label={t("settings.v2.providers.optgroupOAuth")}>
							{restLogin.map((p) => (
								<option key={p.id} value={p.id}>
									{providerDisplayName(p.id, p.name, t)}
								</option>
							))}
						</optgroup>
					)}
					{restApiKey.length > 0 && (
						<optgroup label={t("settings.v2.providers.optgroupApiKey")}>
							{restApiKey.map((p) => (
								<option key={p.id} value={p.id}>
									{p.name}
								</option>
							))}
						</optgroup>
					)}
				</select>
			</div>
			{editing && (
				<ProviderEditor
					provider={editing.provider}
					onClose={() => setEditing(null)}
					onStartLogin={startLogin}
					onSaved={(id) => {
						setEditing(null);
						void checkProvider(id).catch(fail);
					}}
				/>
			)}
		</>
	);
}

/** 模型提供商：默认模型分配（主推理 / 轻量摘要）+ 接口端点与密钥；订阅登录弹窗随页挂载 */
export function ProvidersTab() {
	const t = useT();
	useEffect(() => {
		void useSettingsStore.getState().refresh();
	}, []);
	const openConfigFile = (path: "~/.pi/agent/models.json" | "~/.pi/agent/auth.json") => {
		void getPi().openResourceExternal(path).catch(fail);
	};
	return (
		<section
			id="v2-settings-panel-providers"
			className="v2-providers-panel"
			role="tabpanel"
			aria-labelledby="v2-settings-tab-providers"
			aria-label={t("settings.v2.tab.providers")}
			data-testid="v2-settings-providers"
		>
			<PanelHeader
				title={t("settings.v2.tab.providers")}
				description={t("settings.v2.providers.description")}
			/>
			<GroupLabel>{t("settings.v2.providers.defaultsGroup")}</GroupLabel>
			<DefaultModelRows t={t} />
			<div className="v2-set-group-head">
				<GroupLabel>{t("settings.v2.providers.endpointsGroup")}</GroupLabel>
				<p className="v2-set-group-path-hint" data-testid="v2-providers-storage-hint">
					{t("settings.v2.providers.storagePathBefore")}
					<button
						type="button"
						className="v2-set-path-link"
						data-testid="v2-open-models-json"
						onClick={() => openConfigFile("~/.pi/agent/models.json")}
					>
						<code>~/.pi/agent/models.json</code>
					</button>
					{t("settings.v2.providers.storagePathMiddle")}
					<button
						type="button"
						className="v2-set-path-link"
						data-testid="v2-open-auth-json"
						onClick={() => openConfigFile("~/.pi/agent/auth.json")}
					>
						<code>~/.pi/agent/auth.json</code>
					</button>
				</p>
			</div>
			<ProviderList t={t} />
			<LoginDialog />
		</section>
	);
}
