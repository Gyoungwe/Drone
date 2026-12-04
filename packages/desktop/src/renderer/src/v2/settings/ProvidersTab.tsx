import type { ProviderInfo } from "@drone/shared";
import { useEffect, useMemo, useState } from "react";
import { LoginDialog } from "../../components/settings/providers/LoginDialog";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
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
import { ProviderEditor } from "./ProviderEditor";
import { ProviderRow } from "./ProviderRow";
import { GroupLabel, PanelHeader, Rows, Select, SettingRow } from "./parts";
import { checkProvider } from "./provider-checks";

type T = ReturnType<typeof useT>;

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
	const searchOptions = useMemo(() => {
		const base = [{ value: "", label: t("settings.v2.providers.searchDefault") }, ...options];
		return search && !options.some((opt) => opt.value === search)
			? [...base, { value: search, label: search }]
			: base;
	}, [options, search, t]);
	return (
		<SettingRow
			title={t("settings.v2.providers.search")}
			hint={t("settings.v2.providers.searchHint")}
			control={
				<Select
					label={t("settings.v2.providers.search")}
					disabled={options.length === 0 && !search}
					value={search}
					options={searchOptions}
					onChange={(value) =>
						void setSearchModel(parseRef(value))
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

function DefaultModelRows({ t }: { t: T }) {
	const options = useModelOptions();
	const [summary, setSummary] = useState("");
	// 没存过默认时，显示会话 store 实际选用的模型（首页输入框上那个）
	const effective = useSessionsStore((s) => s.currentModel);
	const [primary, setPrimary] = useState<ModelRef | null>(null);
	useEffect(() => {
		void loadDefaultModel().then(setPrimary).catch(fail);
		void loadSummaryModel().then(setSummary).catch(fail);
	}, []);
	const empty = options.length === 0;
	const primaryValue = refKey(primary ?? effective);
	return (
		<Rows>
			<SettingRow
				title={t("settings.v2.providers.primary")}
				hint={empty ? t("settings.v2.providers.noModels") : t("settings.v2.providers.primaryHint")}
				control={
					<Select
						label={t("settings.v2.providers.primary")}
						disabled={empty}
						value={primaryValue}
						options={primaryValue || empty ? options : [{ value: "", label: "—" }, ...options]}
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
						value={summary}
						options={[{ value: "", label: t("settings.v2.providers.followSession") }, ...options]}
						onChange={(value) =>
							void setSummaryModel(parseRef(value))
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
		</Rows>
	);
}

const NEW_CUSTOM = "__custom__";
type Editing = { provider: ProviderInfo | null } | null;

/**
 * 列表：已配置 / 自定义的提供商常驻；「添加提供商…」里选官方提供商或自定义兼容端点，打开编辑弹窗。
 * 保存成功即关弹窗并检测连通（行内进行态 → 完成态）。
 */
function ProviderList({ t }: { t: T }) {
	const providers = useSettingsStore((s) => s.providers);
	const [editing, setEditing] = useState<Editing>(null);
	const shown = providers.filter((p) => p.configured || p.custom);
	const rest = providers.filter((p) => !shown.includes(p));
	const edit = (provider: ProviderInfo | null) => setEditing({ provider });
	return (
		<>
			<Rows>
				{shown.map((p) => (
					<ProviderRow key={p.id} provider={p} onEdit={edit} />
				))}
			</Rows>
			<div className="v2-set-add">
				<Select
					label={t("settings.v2.providers.add")}
					value=""
					options={[
						{ value: "", label: t("settings.v2.providers.add") },
						{ value: NEW_CUSTOM, label: t("settings.v2.providers.addCustom") },
						...rest.map((p) => ({ value: p.id, label: p.name })),
					]}
					onChange={(id) => {
						if (id === NEW_CUSTOM) edit(null);
						else if (id) edit(rest.find((p) => p.id === id) ?? null);
					}}
				/>
			</div>
			{editing && (
				<ProviderEditor
					provider={editing.provider}
					onClose={() => setEditing(null)}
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
	return (
		<section role="tabpanel" aria-label={t("settings.v2.tab.providers")} data-testid="v2-settings-providers">
			<PanelHeader
				title={t("settings.v2.tab.providers")}
				description={t("settings.v2.providers.description")}
			/>
			<GroupLabel>{t("settings.v2.providers.defaultsGroup")}</GroupLabel>
			<DefaultModelRows t={t} />
			<GroupLabel>{t("settings.v2.providers.endpointsGroup")}</GroupLabel>
			<ProviderList t={t} />
			<LoginDialog />
		</section>
	);
}
