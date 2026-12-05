import type { ProviderInfo, ProviderModelInfo } from "@drone/shared";
import { type KeyboardEvent, useId, useMemo, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { ModelConfigPopover, type ModelTestState, type PopoverAnchor } from "./ModelConfigPopover";
import { Segmented } from "./parts";
import { appendCustomModels, canAppendModels } from "./provider-editor";
import {
	filterModels,
	formatContextWindow,
	formatTokens,
	MODEL_FILTERS,
	type ModelFilter,
	splitModelIds,
} from "./provider-model-filter";
import "./provider-models.css";

type T = ReturnType<typeof useT>;

const FILTER_KEYS = {
	all: "settings.v2.modelPicker.filterAll",
	selected: "settings.v2.modelPicker.filterSelected",
	latest: "settings.v2.modelPicker.filterLatest",
	usage: "settings.v2.modelPicker.filterUsage",
} as const satisfies Record<ModelFilter, string>;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** 悬停提示：精确 ID · 启用状态 · 生效参数 · 用量 · 右键提示 */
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

function ModelChip({
	model,
	hidden,
	test,
	onToggle,
	onOpen,
	t,
}: {
	model: ProviderModelInfo;
	hidden: boolean;
	test: ModelTestState;
	onToggle: () => void;
	onOpen: (anchor: PopoverAnchor) => void;
	t: T;
}) {
	return (
		<li className="v2-pm-item">
			<button
				type="button"
				className={`v2-pm-chip${hidden ? " is-off" : ""}`}
				aria-pressed={!hidden}
				title={chipTooltip(model, hidden, t)}
				data-testid={`v2-model-chip-${model.id}`}
				onClick={onToggle}
				onContextMenu={(event) => {
					event.preventDefault();
					onOpen({ x: event.clientX, y: event.clientY });
				}}
			>
				<span className="v2-pm-check" aria-hidden="true">
					{hidden ? "" : "✓"}
				</span>
				<span className="v2-pm-name">{model.name}</span>
				{model.imageInput && <span className="v2-pm-badge">{t("settings.v2.modelPicker.imageBadge")}</span>}
				{model.hasOverride && model.contextWindow && (
					<span className="v2-pm-badge">{formatContextWindow(model.contextWindow)}</span>
				)}
				{model.usageTokens ? <span className="v2-pm-usage">{formatTokens(model.usageTokens)}</span> : null}
				<ChipTestDot test={test} />
			</button>
			<button
				type="button"
				className="v2-pm-more"
				aria-label={t("settings.v2.modelPicker.settingsAria", { name: model.name })}
				aria-haspopup="dialog"
				onClick={(event) => {
					const rect = event.currentTarget.getBoundingClientRect();
					onOpen({ x: rect.left, y: rect.bottom + 4 });
				}}
			>
				<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="currentColor">
					<circle cx="3" cy="8" r="1.3" />
					<circle cx="8" cy="8" r="1.3" />
					<circle cx="13" cy="8" r="1.3" />
				</svg>
			</button>
		</li>
	);
}

/** 自定义 / 中转条目补充目录外模型 ID（逗号 / 换行批量粘贴拆行），立即落盘 */
function AddModelsRow({
	provider,
	onAdded,
	t,
}: {
	provider: ProviderInfo;
	onAdded?: (ids: string[]) => void;
	t: T;
}) {
	const inputId = useId();
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const ids = splitModelIds(
		text,
		provider.models.map((m) => m.id),
	);
	const add = () => {
		if (ids.length === 0) return;
		setBusy(true);
		void useSettingsStore
			.getState()
			.updateCustom(appendCustomModels(provider, ids))
			.then(() => {
				onAdded?.(ids);
				setText("");
				pushToast("info", "settings.v2.saved", t("settings.v2.modelPicker.added", { count: ids.length }));
			})
			.catch((error: unknown) => pushToast("error", "contextMenu.failed", errorText(error)))
			.finally(() => setBusy(false));
	};
	return (
		<div className="v2-pm-add">
			<label className="sr-only" htmlFor={inputId}>
				{t("settings.v2.modelPicker.addPlaceholder")}
			</label>
			<textarea
				id={inputId}
				rows={1}
				className="v2-set-input v2-pm-add-input"
				value={text}
				placeholder={t("settings.v2.modelPicker.addPlaceholder")}
				spellCheck={false}
				onChange={(event) => setText(event.target.value)}
			/>
			<button type="button" className="v2-set-btn" disabled={busy || ids.length === 0} onClick={add}>
				{t("settings.v2.modelPicker.add")}
			</button>
		</div>
	);
}

/** 表单里的搜索框按 Enter 不提交外层编辑弹窗 */
const swallowEnter = (event: KeyboardEvent<HTMLInputElement>) => {
	if (event.key === "Enter") event.preventDefault();
};

/** 标题 + 四档筛选 + 搜索；全选 / 全不选只作用于当前筛选结果 */
function PickerToolbar({
	titleId,
	filter,
	onFilter,
	query,
	onQuery,
	onBulk,
	bulkDisabled,
	count,
	t,
}: {
	titleId: string;
	filter: ModelFilter;
	onFilter: (filter: ModelFilter) => void;
	query: string;
	onQuery: (query: string) => void;
	onBulk: (hide: boolean) => void;
	bulkDisabled: boolean;
	count: string;
	t: T;
}) {
	return (
		<>
			<div className="v2-pm-head">
				<span id={titleId} className="v2-pm-title">
					{t("settings.v2.modelPicker.title")}
				</span>
				<Segmented
					label={t("settings.v2.modelPicker.filterLabel")}
					value={filter}
					options={MODEL_FILTERS.map((value) => ({ value, label: t(FILTER_KEYS[value]) }))}
					onChange={onFilter}
				/>
				<input
					type="search"
					className="v2-set-input v2-pm-search"
					value={query}
					placeholder={t("settings.v2.modelPicker.search")}
					aria-label={t("settings.v2.modelPicker.search")}
					onKeyDown={swallowEnter}
					onChange={(event) => onQuery(event.target.value)}
				/>
			</div>
			<div className="v2-pm-bulk">
				<button type="button" className="v2-set-btn" disabled={bulkDisabled} onClick={() => onBulk(false)}>
					{t("settings.v2.modelPicker.selectAll")}
				</button>
				<button type="button" className="v2-set-btn" disabled={bulkDisabled} onClick={() => onBulk(true)}>
					{t("settings.v2.modelPicker.selectNone")}
				</button>
				<span className="v2-pm-count">{count}</span>
			</div>
		</>
	);
}

/**
 * 提供商可用模型胶囊选择：四档筛选 + 搜索 + 全选 / 全不选；左键切换启用，右键或「⋯」打开单模型弹层
 * （单独测试、图片输入、上下文窗口）。启用状态写 model-prefs 的 hiddenModels，属性写 models.json。
 */
export function ProviderModelPicker({
	provider,
	onModelsAdded,
}: {
	provider: ProviderInfo;
	onModelsAdded?: (ids: string[]) => void;
}) {
	const t = useT();
	const titleId = useId();
	const hiddenList = useSettingsStore((s) => s.modelPrefs?.hiddenModels[provider.id]);
	const hidden = useMemo(() => new Set(hiddenList ?? []), [hiddenList]);
	const [filter, setFilter] = useState<ModelFilter>("all");
	const [query, setQuery] = useState("");
	const [menu, setMenu] = useState<{ modelId: string; anchor: PopoverAnchor } | null>(null);
	const [tests, setTests] = useState<Record<string, ModelTestState>>({});
	const shown = useMemo(
		() => filterModels(provider.models, filter, hidden, query),
		[provider.models, filter, hidden, query],
	);
	const store = useSettingsStore.getState;
	const shownIds = shown.map((m) => m.id);
	const selected = provider.models.filter((m) => !hidden.has(m.id)).length;
	const menuModel = menu ? provider.models.find((m) => m.id === menu.modelId) : undefined;
	const runTest = (modelId: string) => {
		setTests((s) => ({ ...s, [modelId]: "testing" }));
		void getPi()
			.testProvider(provider.id, modelId)
			.catch((error: unknown) => ({ ok: false, error: errorText(error) }))
			.then((result) => setTests((s) => ({ ...s, [modelId]: result })));
	};

	return (
		<section className="v2-pm" aria-labelledby={titleId} data-testid="v2-provider-model-picker">
			<PickerToolbar
				titleId={titleId}
				filter={filter}
				onFilter={setFilter}
				query={query}
				onQuery={setQuery}
				onBulk={(hide) => void store().setModelsHidden(provider.id, shownIds, hide)}
				bulkDisabled={shownIds.length === 0}
				count={t("settings.v2.modelPicker.count", { selected, total: provider.models.length })}
				t={t}
			/>
			{shown.length === 0 ? (
				<p className="v2-pm-empty">
					{t(filter === "usage" ? "settings.v2.modelPicker.emptyUsage" : "settings.v2.modelPicker.empty")}
				</p>
			) : (
				<ul className="v2-pm-chips">
					{shown.map((model) => (
						<ModelChip
							key={model.id}
							model={model}
							hidden={hidden.has(model.id)}
							test={tests[model.id]}
							onToggle={() => void store().setModelHidden(provider.id, model.id, !hidden.has(model.id))}
							onOpen={(anchor) => setMenu({ modelId: model.id, anchor })}
							t={t}
						/>
					))}
				</ul>
			)}
			{canAppendModels(provider) && <AddModelsRow provider={provider} onAdded={onModelsAdded} t={t} />}
			{menu && menuModel && (
				<ModelConfigPopover
					key={menu.modelId}
					providerId={provider.id}
					model={menuModel}
					anchor={menu.anchor}
					test={tests[menu.modelId]}
					onTest={() => runTest(menu.modelId)}
					onClose={() => setMenu(null)}
				/>
			)}
		</section>
	);
}
