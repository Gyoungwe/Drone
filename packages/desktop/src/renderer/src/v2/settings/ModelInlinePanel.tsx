import type {
	ProviderInfo,
	ProviderModelInfo,
	ProviderModelOverrideInput,
	ProviderTestResult,
} from "@drone/shared";
import { useEffect, useId, useRef, useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import { localizeRuntimeMessage } from "../../i18n/localize-runtime-message";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { PopupText } from "../blocks/PopupText";
import { FilterPillGroup, Select, Switch, V2Button } from "../primitives";
import { appendCustomModels } from "./provider-editor";
import {
	CONTEXT_PRESETS,
	formatContextWindow,
	parseContextWindow,
	splitModelIds,
} from "./provider-model-filter";

export type ModelTestState = ProviderTestResult | "testing" | undefined;
export interface ProviderDraftCredentials {
	id?: string;
	name?: string;
	baseUrl?: string;
	apiKey?: string;
	api?: string;
}

type Overrides = Omit<ProviderModelOverrideInput, "providerId" | "modelId">;
type T = ReturnType<typeof useT>;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function TestLine({ test, t }: { test: ModelTestState; t: T }) {
	const language = useI18nStore((s) => s.language);
	if (!test) return null;
	const ok = test !== "testing" && test.ok;
	const cls = test === "testing" ? "" : ok ? " is-ok" : " is-fail";
	const text =
		test === "testing"
			? t("settings.v2.modelPicker.testing")
			: ok
				? t("settings.v2.modelPicker.testOk")
				: t("settings.v2.modelPicker.testFail", {
						error: test.error ? localizeRuntimeMessage(test.error, language) : "",
					});
	return (
		<div className={`v2-pm-test${cls}`} role={test !== "testing" && !ok ? "alert" : "status"}>
			<span className={`v2-pm-dot${test === "testing" ? " is-testing" : ""}`} aria-hidden="true" />
			<span>{text}</span>
		</div>
	);
}

function changedOverrides(
	model: ProviderModelInfo,
	image: boolean,
	context: number | null,
): Overrides | null {
	const input: Overrides = {};
	if (image !== Boolean(model.imageInput)) input.imageInput = image;
	if (context !== null && context !== model.contextWindow) input.contextWindow = context;
	return Object.keys(input).length > 0 ? input : null;
}

interface InlinePanelProps {
	providerId: string;
	models: readonly ProviderModelInfo[];
	model: ProviderModelInfo;
	onSelectModel: (modelId: string) => void;
	test: ModelTestState;
	onTest: () => void;
	selectedIds: readonly string[];
	testingSelected: boolean;
	onTestSelected: () => void;
	canPersistOverride: boolean;
}

function InlineTestRow(p: InlinePanelProps & { t: T }) {
	return (
		<div className="v2-pm-inline-row v2-pm-inline-test-row">
			<div className="v2-pm-inline-target">
				<Select
					size="sm"
					className="v2-pm-inline-select"
					label={p.t("settings.v2.modelPicker.targetModelLabel")}
					value={p.model.id}
					options={p.models.map((item) => ({ value: item.id, label: item.name }))}
					onChange={p.onSelectModel}
				/>
				<code className="v2-pm-inline-id">{p.model.id}</code>
			</div>
			<div className="v2-pm-inline-test-actions">
				<V2Button
					size="sm"
					data-testid="v2-test-selected-model"
					disabled={p.test === "testing" || !p.canPersistOverride}
					onClick={p.onTest}
				>
					{p.t("settings.v2.modelPicker.test")}
				</V2Button>
				{p.selectedIds.length > 1 && (
					<V2Button
						size="sm"
						data-testid="v2-test-checked-models"
						disabled={p.testingSelected || !p.canPersistOverride}
						onClick={p.onTestSelected}
					>
						{p.t("settings.v2.modelPicker.testSelected", { count: p.selectedIds.length })}
					</V2Button>
				)}
				<TestLine test={p.test} t={p.t} />
			</div>
		</div>
	);
}

function InlineConfigRow(p: {
	image: boolean;
	onImage: (next: boolean) => void;
	context: string;
	onContext: (next: string) => void;
	invalid: boolean;
	busy: boolean;
	hasOverride: boolean;
	hasChanges: boolean;
	canPersistOverride: boolean;
	onReset: () => void;
	onSave: () => void;
	t: T;
}) {
	const ctxInputId = useId();
	return (
		<div className="v2-pm-inline-row v2-pm-inline-config-row">
			<div className="v2-pm-inline-switch">
				<span className="v2-pm-inline-label">{p.t("settings.v2.modelPicker.imageInput")}</span>
				<Switch
					checked={p.image}
					disabled={!p.canPersistOverride}
					aria-label={p.t("settings.v2.modelPicker.imageInput")}
					onCheckedChange={p.onImage}
				/>
			</div>
			<div className="v2-pm-inline-ctx">
				<label className="v2-pm-inline-label" htmlFor={ctxInputId}>
					{p.t("settings.v2.modelPicker.contextWindow")}
				</label>
				<FilterPillGroup
					mode="single"
					className="v2-pm-presets"
					ariaLabel={p.t("settings.v2.modelPicker.contextWindow")}
					items={CONTEXT_PRESETS.map((preset) => ({
						id: String(preset),
						label: formatContextWindow(preset),
						active: parseContextWindow(p.context) === preset,
					}))}
					onToggle={(id) => p.onContext(formatContextWindow(Number(id)))}
				/>
				<input
					id={ctxInputId}
					className="v2-set-input v2-pm-inline-ctx-input"
					value={p.context}
					placeholder={p.t("settings.v2.modelPicker.contextPlaceholder")}
					aria-invalid={p.invalid}
					autoCorrect="off"
					autoCapitalize="none"
					spellCheck={false}
					onChange={(e) => p.onContext(e.target.value)}
				/>
			</div>
			<div className="v2-pm-inline-actions">
				{p.hasOverride && p.canPersistOverride && (
					<V2Button size="sm" disabled={p.busy} onClick={p.onReset}>
						{p.t("settings.v2.modelPicker.reset")}
					</V2Button>
				)}
				<V2Button
					variant="primary"
					size="sm"
					disabled={p.busy || p.invalid || !p.canPersistOverride || !p.hasChanges}
					onClick={p.onSave}
				>
					{p.t("settings.v2.modelPicker.save")}
				</V2Button>
			</div>
		</div>
	);
}

/** 模型列表正下方的内联单模型测试与属性配置面板（零弹窗） */
export function ModelInlinePanel(p: InlinePanelProps) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const [image, setImage] = useState(Boolean(p.model.imageInput));
	const [context, setContext] = useState(
		p.model.contextWindow ? formatContextWindow(p.model.contextWindow) : "",
	);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		setImage(Boolean(p.model.imageInput));
		setContext(p.model.contextWindow ? formatContextWindow(p.model.contextWindow) : "");
		setError(null);
	}, [p.model.imageInput, p.model.contextWindow]);

	const parsed = context.trim() ? parseContextWindow(context) : null;
	const invalid = context.trim() !== "" && parsed === null;
	const hasChanges = changedOverrides(p.model, image, parsed) !== null;
	const persist = (input: Overrides) => {
		if (!p.canPersistOverride) return;
		setBusy(true);
		setError(null);
		void useSettingsStore
			.getState()
			.setModelOverride({ providerId: p.providerId, modelId: p.model.id, ...input })
			.then(() => pushToast("info", "settings.v2.saved", t("settings.v2.modelPicker.saved")))
			.catch((e: unknown) => setError(errMsg(e)))
			.finally(() => setBusy(false));
	};

	return (
		<div className="v2-pm-inline-panel" data-testid="v2-model-inline-panel">
			<InlineTestRow {...p} t={t} />
			<InlineConfigRow
				image={image}
				onImage={setImage}
				context={context}
				onContext={setContext}
				invalid={invalid}
				busy={busy}
				hasOverride={Boolean(p.model.hasOverride)}
				hasChanges={hasChanges}
				canPersistOverride={p.canPersistOverride}
				onReset={() => persist({ imageInput: null, contextWindow: null, maxTokens: null })}
				onSave={() => {
					const input = changedOverrides(p.model, image, parsed);
					if (input) persist(input);
				}}
				t={t}
			/>
			{invalid && <span className="v2-pm-inline-error">{t("settings.v2.modelPicker.contextInvalid")}</span>}
			{error && (
				<div className="v2-pm-inline-error" role="alert">
					<PopupText text={localizeRuntimeMessage(error, language)} />
				</div>
			)}
		</div>
	);
}

export function useModelSync(
	targetId: string,
	draft: ProviderDraftCredentials | undefined,
	onSynced: ((models: ProviderModelInfo[]) => void) | undefined,
	t: T,
) {
	const [syncing, setSyncing] = useState(false);
	const syncingRef = useRef(false);
	const runSync = () => {
		if (syncingRef.current) return;
		if (!targetId)
			return pushToast("error", "contextMenu.failed", t("settings.v2.modelPicker.syncNeedIdOrUrl"));
		syncingRef.current = true;
		setSyncing(true);
		const store = useSettingsStore.getState;
		void store()
			.syncProviderModels({
				providerId: targetId,
				baseUrl: draft?.baseUrl?.trim() || undefined,
				apiKey: draft?.apiKey?.trim() || undefined,
				api: draft?.api?.trim() || undefined,
				name: draft?.name?.trim() || undefined,
			})
			.then((result) => {
				const refreshed = store().providers.find((item) => item.id === targetId);
				if (refreshed) onSynced?.(refreshed.models);
				const msg = t("settings.v2.modelPicker.syncedUpstream", { count: result.synced });
				pushToast("info", "settings.v2.saved", msg);
			})
			.catch((e: unknown) => pushToast("error", "contextMenu.failed", errMsg(e)))
			.finally(() => {
				syncingRef.current = false;
				setSyncing(false);
			});
	};
	return { syncing, runSync };
}

/** 自定义 / 中转条目补充目录外模型 ID（逗号 / 换行批量粘贴拆行） */
export function AddModelsRow(p: {
	provider: ProviderInfo;
	persisted: boolean;
	onAdded?: (ids: string[]) => void;
	t: T;
}) {
	const inputId = useId();
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const ids = splitModelIds(
		text,
		p.provider.models.map((m) => m.id),
	);
	const add = () => {
		if (ids.length === 0) return;
		if (!p.persisted) {
			p.onAdded?.(ids);
			return setText("");
		}
		setBusy(true);
		void useSettingsStore
			.getState()
			.updateCustom(appendCustomModels(p.provider, ids))
			.then(() => {
				p.onAdded?.(ids);
				setText("");
				pushToast("info", "settings.v2.saved", p.t("settings.v2.modelPicker.added", { count: ids.length }));
			})
			.catch((e: unknown) => pushToast("error", "contextMenu.failed", errMsg(e)))
			.finally(() => setBusy(false));
	};
	return (
		<div className="v2-pm-add">
			<label className="sr-only" htmlFor={inputId}>
				{p.t("settings.v2.modelPicker.addPlaceholder")}
			</label>
			<textarea
				id={inputId}
				rows={1}
				className="v2-set-input v2-pm-add-input"
				value={text}
				placeholder={p.t("settings.v2.modelPicker.addPlaceholder")}
				spellCheck={false}
				onChange={(e) => setText(e.target.value)}
			/>
			<V2Button size="sm" disabled={busy || ids.length === 0} onClick={add}>
				{p.t("settings.v2.modelPicker.add")}
			</V2Button>
		</div>
	);
}
