import { isModelHidden, type ProviderInfo, type ProviderModelInfo } from "@drone/shared";
import { type KeyboardEvent, useId, useMemo, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { formatErrorMessage as errorText } from "../../lib/format";
import { useSettingsStore } from "../../stores/settings";
import { Segmented, StatusChip, V2Button } from "../primitives";
import {
	AddModelsRow,
	ModelInlinePanel,
	type ModelTestState,
	type ProviderDraftCredentials,
	useModelSync,
} from "./ModelInlinePanel";
import { canAppendModels } from "./provider-editor";
import {
	filterModels,
	formatContextWindow,
	formatTokens,
	MODEL_FILTERS,
	type ModelFilter,
} from "./provider-model-filter";
import "./provider-models.css";

export type { ProviderDraftCredentials };

type T = ReturnType<typeof useT>;

const FILTER_KEYS = {
	all: "settings.v2.modelPicker.filterAll",
	selected: "settings.v2.modelPicker.filterSelected",
	latest: "settings.v2.modelPicker.filterLatest",
	usage: "settings.v2.modelPicker.filterUsage",
} as const satisfies Record<ModelFilter, string>;

const swallowEnter = (event: KeyboardEvent<HTMLInputElement>) => {
	if (event.key === "Enter") event.preventDefault();
};

/** 悬停提示：精确 ID · 启用状态 · 生效参数 · 用量 · 点选提示 */
export function chipTooltip(model: ProviderModelInfo, hidden: boolean, t: T): string {
	const context = model.contextWindow
		? formatContextWindow(model.contextWindow)
		: t("settings.v2.modelPicker.unknownContext");
	const modality = model.imageInput
		? t("settings.v2.modelPicker.image")
		: t("settings.v2.modelPicker.textOnly");
	return [
		model.id,
		hidden ? t("settings.v2.modelPicker.tipHidden") : t("settings.v2.modelPicker.tipEnabled"),
		t("settings.v2.modelPicker.tipParams", { context, modality }),
		model.usageTokens
			? t("settings.v2.modelPicker.tipUsage", { tokens: model.usageTokens.toLocaleString() })
			: "",
		t("settings.v2.modelPicker.tipContext"),
	]
		.filter(Boolean)
		.join("\n");
}

function ChipTestDot({ test }: { test: ModelTestState }) {
	if (!test) return null;
	const tone = test === "testing" ? "is-testing" : test.ok ? "is-ok" : "is-fail";
	return <span className={`v2-pm-dot ${tone}`} aria-hidden="true" />;
}

function ModelChip(p: {
	model: ProviderModelInfo;
	hidden: boolean;
	active: boolean;
	test: ModelTestState;
	onToggle: () => void;
	onSelect: () => void;
	t: T;
}) {
	const { model, hidden, active, test, onToggle, onSelect, t } = p;
	return (
		<li className={`v2-pm-item${hidden ? " is-off" : ""}${active ? " is-active" : ""}`}>
			<button
				type="button"
				className="v2-pm-toggle"
				aria-pressed={!hidden}
				aria-label={t("settings.v2.modelPicker.toggleModelAria", { name: model.name })}
				data-testid={`v2-model-toggle-${model.id}`}
				onClick={onToggle}
			>
				{hidden ? "" : "✓"}
			</button>
			<button
				type="button"
				className={`v2-pm-chip${hidden ? " is-off" : ""}`}
				aria-pressed={active}
				title={chipTooltip(model, hidden, t)}
				data-testid={`v2-model-chip-${model.id}`}
				onClick={onSelect}
			>
				<span className="v2-pm-name">{model.name}</span>
				{model.imageInput && <span className="v2-pm-badge">{t("settings.v2.modelPicker.imageBadge")}</span>}
				{model.hasOverride && model.contextWindow && (
					<span className="v2-pm-badge">{formatContextWindow(model.contextWindow)}</span>
				)}
				{model.usageTokens ? <span className="v2-pm-usage">{formatTokens(model.usageTokens)}</span> : null}
				<ChipTestDot test={test} />
			</button>
		</li>
	);
}

function PickerToolbar(p: {
	titleId: string;
	filter: ModelFilter;
	onFilter: (filter: ModelFilter) => void;
	query: string;
	onQuery: (query: string) => void;
	onBulk: (hide: boolean) => void;
	bulkDisabled: boolean;
	onSync: () => void;
	syncing: boolean;
	syncDisabled: boolean;
	count: string;
	t: T;
}) {
	return (
		<>
			<div className="v2-pm-head">
				<span id={p.titleId} className="v2-pm-title">
					{p.t("settings.v2.modelPicker.title")}
				</span>
				<Segmented
					label={p.t("settings.v2.modelPicker.filterLabel")}
					value={p.filter}
					options={MODEL_FILTERS.map((value) => ({ value, label: p.t(FILTER_KEYS[value]) }))}
					onChange={p.onFilter}
				/>
				<input
					type="search"
					className="v2-set-input v2-pm-search"
					value={p.query}
					placeholder={p.t("settings.v2.modelPicker.search")}
					aria-label={p.t("settings.v2.modelPicker.search")}
					onKeyDown={swallowEnter}
					onChange={(event) => p.onQuery(event.target.value)}
				/>
			</div>
			<div className="v2-pm-bulk">
				<V2Button size="sm" disabled={p.bulkDisabled} onClick={() => p.onBulk(false)}>
					{p.t("settings.v2.modelPicker.selectAll")}
				</V2Button>
				<V2Button size="sm" disabled={p.bulkDisabled} onClick={() => p.onBulk(true)}>
					{p.t("settings.v2.modelPicker.selectNone")}
				</V2Button>
				<V2Button
					size="sm"
					className="v2-pm-sync-btn"
					data-testid="v2-sync-upstream-models"
					disabled={p.syncing || p.syncDisabled}
					onClick={p.onSync}
				>
					{p.t(
						p.syncing ? "settings.v2.modelPicker.syncingUpstream" : "settings.v2.modelPicker.syncUpstream",
					)}
				</V2Button>
				<span className="v2-pm-count">{p.count}</span>
			</div>
		</>
	);
}

function ModelChipList(p: {
	shown: readonly ProviderModelInfo[];
	filter: ModelFilter;
	hidden: ReadonlySet<string>;
	activeId: string | undefined;
	tests: Readonly<Record<string, ModelTestState>>;
	onToggle: (modelId: string) => void;
	onSelect: (modelId: string) => void;
	t: T;
}) {
	if (p.shown.length === 0) {
		return (
			<p className="v2-pm-empty">
				{p.t(p.filter === "usage" ? "settings.v2.modelPicker.emptyUsage" : "settings.v2.modelPicker.empty")}
			</p>
		);
	}
	return (
		<ul className="v2-pm-chips">
			{p.shown.map((model) => (
				<ModelChip
					key={model.id}
					model={model}
					hidden={p.hidden.has(model.id)}
					active={p.activeId === model.id}
					test={p.tests[model.id]}
					onToggle={() => p.onToggle(model.id)}
					onSelect={() => p.onSelect(model.id)}
					t={p.t}
				/>
			))}
		</ul>
	);
}

function usePickerState(provider: ProviderInfo) {
	const modelPrefs = useSettingsStore((s) => s.modelPrefs);
	const defaultHidden = Boolean(modelPrefs?.hiddenProviders?.includes(provider.id));
	const hidden = useMemo(
		() =>
			new Set(provider.models.filter((m) => isModelHidden(modelPrefs, provider.id, m.id)).map((m) => m.id)),
		[modelPrefs, provider.id, provider.models],
	);
	const [filter, setFilter] = useState<ModelFilter>("all");
	const [query, setQuery] = useState("");
	const [activeId, setActiveId] = useState<string | null>(null);
	const [tests, setTests] = useState<Record<string, ModelTestState>>({});
	const shown = useMemo(
		() => filterModels(provider.models, filter, hidden, query),
		[provider.models, filter, hidden, query],
	);
	const enabledIds = provider.models.filter((m) => !hidden.has(m.id)).map((m) => m.id);
	const activeModel =
		(activeId ? provider.models.find((m) => m.id === activeId) : undefined) ?? shown[0] ?? provider.models[0];
	const runTest = (modelId: string) => {
		setTests((s) => ({ ...s, [modelId]: "testing" }));
		void getPi()
			.testProvider(provider.id, modelId)
			.catch((error: unknown) => ({ ok: false, error: errorText(error) }))
			.then((result) => setTests((s) => ({ ...s, [modelId]: result })));
	};
	return {
		defaultHidden,
		hidden,
		filter,
		setFilter,
		query,
		setQuery,
		setActiveId,
		tests,
		shown,
		enabledIds,
		activeModel,
		runTest,
	};
}

function applyBulkVisibility(
	providerId: string,
	filter: ModelFilter,
	query: string,
	enabledIds: readonly string[],
	shown: readonly ProviderModelInfo[],
	hide: boolean,
): void {
	const store = useSettingsStore.getState();
	// 全选也写入完整白名单：退出 hiddenProviders 会让后续同步的新模型默认放行。
	if (hide && filter === "all" && !query.trim()) {
		void store.setProviderHidden(providerId, true);
		return;
	}
	const selected = new Set(enabledIds);
	for (const model of shown) {
		if (hide) selected.delete(model.id);
		else selected.add(model.id);
	}
	if (selected.size) void store.setModelsHidden(providerId, [...selected], false);
	else void store.setProviderHidden(providerId, true);
}

function toggleModelSelection(
	providerId: string,
	enabledIds: readonly string[],
	modelId: string,
	selected: boolean,
) {
	const next = new Set(enabledIds);
	if (selected) next.add(modelId);
	else next.delete(modelId);
	const store = useSettingsStore.getState();
	if (next.size) void store.setModelsHidden(providerId, [...next], false);
	else void store.setProviderHidden(providerId, true);
}

/** 提供商可用模型胶囊选择 + 下方内联单模型测试与属性配置面板（零弹窗） */
export function ProviderModelPicker({
	provider,
	draft,
	persisted = true,
	onModelsAdded,
	onSynced,
}: {
	provider: ProviderInfo;
	draft?: ProviderDraftCredentials;
	persisted?: boolean;
	onModelsAdded?: (ids: string[]) => void;
	onSynced?: (models: ProviderModelInfo[]) => void;
}) {
	const t = useT();
	const titleId = useId();
	const s = usePickerState(provider);
	const activeModel = s.activeModel;
	const targetId = (draft?.id ?? provider.id).trim();
	const syncDisabled = !targetId || (!persisted && !(draft?.baseUrl ?? provider.baseUrl)?.trim());
	const { syncing, runSync } = useModelSync(targetId, draft, onSynced, t);

	return (
		<section className="v2-pm" aria-labelledby={titleId} data-testid="v2-provider-model-picker">
			<PickerToolbar
				titleId={titleId}
				filter={s.filter}
				onFilter={s.setFilter}
				query={s.query}
				onQuery={s.setQuery}
				onBulk={(hide) => applyBulkVisibility(provider.id, s.filter, s.query, s.enabledIds, s.shown, hide)}
				bulkDisabled={!persisted || s.shown.length === 0}
				onSync={runSync}
				syncing={syncing}
				syncDisabled={syncDisabled}
				count={t("settings.v2.modelPicker.count", {
					selected: s.enabledIds.length,
					total: provider.models.length,
				})}
				t={t}
			/>
			{s.defaultHidden && (
				<div className="v2-pm-policy-hint" data-testid="v2-provider-default-hidden-hint">
					<StatusChip tone="warn">{t("settings.v2.modelPicker.defaultHiddenHint")}</StatusChip>
				</div>
			)}
			<ModelChipList
				shown={s.shown}
				filter={s.filter}
				hidden={s.hidden}
				activeId={activeModel?.id}
				tests={s.tests}
				onToggle={(id) => persisted && toggleModelSelection(provider.id, s.enabledIds, id, s.hidden.has(id))}
				onSelect={s.setActiveId}
				t={t}
			/>
			{activeModel && (
				<ModelInlinePanel
					key={activeModel.id}
					providerId={provider.id}
					models={provider.models}
					model={activeModel}
					onSelectModel={s.setActiveId}
					test={s.tests[activeModel.id]}
					onTest={() => s.runTest(activeModel.id)}
					selectedIds={s.enabledIds}
					testingSelected={s.enabledIds.some((id) => s.tests[id] === "testing")}
					onTestSelected={() => s.enabledIds.forEach(s.runTest)}
					canPersistOverride={persisted}
				/>
			)}
			{(canAppendModels(provider) || !persisted) && (
				<AddModelsRow provider={provider} persisted={persisted} onAdded={onModelsAdded} t={t} />
			)}
		</section>
	);
}
