import type { ProviderModelInfo, ProviderModelOverrideInput, ProviderTestResult } from "@drone/shared";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Switch } from "../../components/ui/Switch";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { PopupText } from "../blocks/PopupText";
import { CONTEXT_PRESETS, formatContextWindow, parseContextWindow } from "./provider-model-filter";
import "./provider-models.css";

export type ModelTestState = ProviderTestResult | "testing" | undefined;
/** 弹层锚点（视口坐标）：右键 = 光标位置，小设置按钮 = 按钮左下角 */
export interface PopoverAnchor {
	x: number;
	y: number;
}

type Overrides = Omit<ProviderModelOverrideInput, "providerId" | "modelId">;
type T = ReturnType<typeof useT>;

/**
 * 顶层 popover（`popover="manual"` 避免 macOS 右键 `pointerdown -> contextmenu -> pointerup`
 * 手势在松开右键时被 `popover="auto"` 的 light-dismiss 立即误关）；
 * 捕获阶段监听外部 `pointerdown` 与 `Escape`，只关本弹层、不把外层编辑弹窗一起关掉。
 */
function usePopoverLifecycle(ref: RefObject<HTMLDivElement | null>, onClose: () => void): void {
	const closeRef = useRef(onClose);
	closeRef.current = onClose;
	useEffect(() => {
		const element = ref.current;
		if (!element) return;
		element.showPopover();
		element.querySelector<HTMLElement>("button")?.focus();
		const onPointerDown = (event: PointerEvent) => {
			if (event.target instanceof Node && element.contains(event.target)) return;
			closeRef.current();
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			closeRef.current();
		};
		window.addEventListener("pointerdown", onPointerDown, true);
		window.addEventListener("keydown", onKey, true);
		return () => {
			window.removeEventListener("pointerdown", onPointerDown, true);
			window.removeEventListener("keydown", onKey, true);
		};
	}, [ref]);
}

function TestLine({ test, t }: { test: ModelTestState; t: T }) {
	if (!test) return null;
	if (test === "testing")
		return (
			<div className="v2-pm-test" role="status">
				{t("settings.v2.modelPicker.testing")}
			</div>
		);
	return (
		<div className={`v2-pm-test ${test.ok ? "is-ok" : "is-fail"}`} role={test.ok ? "status" : "alert"}>
			<span className="v2-pm-dot" aria-hidden="true" />
			<span>
				{test.ok
					? t("settings.v2.modelPicker.testOk")
					: t("settings.v2.modelPicker.testFail", { error: test.error ?? "" })}
			</span>
		</div>
	);
}

/** 只提交与当前生效值不同的项；没有变化返回 null */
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

function ContextField({ value, onChange, t }: { value: string; onChange: (v: string) => void; t: T }) {
	const inputId = useId();
	const invalid = value.trim() !== "" && parseContextWindow(value) === null;
	return (
		<div className="v2-pm-pop-field">
			<label className="v2-set-field-label" htmlFor={inputId}>
				{t("settings.v2.modelPicker.contextWindow")}
			</label>
			<div className="v2-pm-presets">
				{CONTEXT_PRESETS.map((preset) => {
					const label = formatContextWindow(preset);
					return (
						<button
							key={preset}
							type="button"
							className="v2-pm-preset"
							aria-pressed={parseContextWindow(value) === preset}
							onClick={() => onChange(label)}
						>
							{label}
						</button>
					);
				})}
			</div>
			<input
				id={inputId}
				className="v2-set-input"
				value={value}
				placeholder={t("settings.v2.modelPicker.contextPlaceholder")}
				aria-invalid={invalid}
				autoCorrect="off"
				autoCapitalize="none"
				spellCheck={false}
				onChange={(event) => onChange(event.target.value)}
			/>
			{invalid && <span className="v2-pm-pop-error">{t("settings.v2.modelPicker.contextInvalid")}</span>}
		</div>
	);
}

function clampPopoverAnchor(anchor: PopoverAnchor): PopoverAnchor {
	if (typeof window === "undefined") return anchor;
	const maxX = window.innerWidth > 0 ? Math.max(16, window.innerWidth - 16) : anchor.x;
	const maxY = window.innerHeight > 0 ? Math.max(48, window.innerHeight - 16) : anchor.y;
	return {
		x: Math.min(Math.max(16, anchor.x), maxX),
		y: Math.min(Math.max(48, anchor.y), maxY),
	};
}

/** 单模型操作与配置弹层：单独测试 + 图片输入开关 + 上下文窗口（写 models.json modelOverrides） */
export function ModelConfigPopover({
	providerId,
	model,
	anchor,
	test,
	onTest,
	onClose,
}: {
	providerId: string;
	model: ProviderModelInfo;
	anchor: PopoverAnchor;
	test: ModelTestState;
	onTest: () => void;
	onClose: () => void;
}) {
	const t = useT();
	const ref = useRef<HTMLDivElement>(null);
	const titleId = useId();
	const [image, setImage] = useState(Boolean(model.imageInput));
	const [context, setContext] = useState(model.contextWindow ? formatContextWindow(model.contextWindow) : "");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	usePopoverLifecycle(ref, onClose);
	const parsed = context.trim() ? parseContextWindow(context) : null;
	const invalid = context.trim() !== "" && parsed === null;

	const persist = (input: Overrides) => {
		setBusy(true);
		setError(null);
		void useSettingsStore
			.getState()
			.setModelOverride({ providerId, modelId: model.id, ...input })
			.then(() => {
				pushToast("info", "settings.v2.saved", t("settings.v2.modelPicker.saved"));
				onClose();
			})
			.catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
			.finally(() => setBusy(false));
	};
	const save = () => {
		const input = changedOverrides(model, image, parsed);
		if (input) persist(input);
		else onClose();
	};

	const safeAnchor = clampPopoverAnchor(anchor);

	return createPortal(
		<>
			<span className="v2-pm-anchor" style={{ left: safeAnchor.x, top: safeAnchor.y }} aria-hidden="true" />
			<div
				ref={ref}
				popover="manual"
				role="dialog"
				aria-labelledby={titleId}
				className="v2-pm-pop"
				data-testid="v2-model-config-popover"
			>
				<div className="v2-pm-pop-head">
					<span id={titleId} className="v2-pm-pop-title">
						{model.name}
					</span>
					<code className="v2-pm-pop-id">{model.id}</code>
				</div>
				<div className="v2-pm-pop-test">
					<button type="button" className="v2-set-btn" disabled={test === "testing"} onClick={onTest}>
						{t("settings.v2.modelPicker.test")}
					</button>
					<TestLine test={test} t={t} />
				</div>
				<div className="v2-pm-pop-row">
					<span className="v2-pm-pop-label">{t("settings.v2.modelPicker.imageInput")}</span>
					<Switch
						checked={image}
						aria-label={t("settings.v2.modelPicker.imageInput")}
						onCheckedChange={setImage}
					/>
				</div>
				<ContextField value={context} onChange={setContext} t={t} />
				{error && (
					<div className="v2-pm-pop-error" role="alert">
						<PopupText text={error} />
					</div>
				)}
				<div className="v2-pm-pop-actions">
					{model.hasOverride && (
						<button
							type="button"
							className="v2-set-btn"
							disabled={busy}
							onClick={() => persist({ imageInput: null, contextWindow: null, maxTokens: null })}
						>
							{t("settings.v2.modelPicker.reset")}
						</button>
					)}
					<button type="button" className="v2-set-btn is-primary" disabled={busy || invalid} onClick={save}>
						{t("settings.v2.modelPicker.save")}
					</button>
				</div>
			</div>
		</>,
		document.body,
	);
}
