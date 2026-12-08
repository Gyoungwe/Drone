import { type CSSProperties, useEffect, useId, useRef, useState } from "react";
import { useT } from "../../i18n";
import { clampThinkingLevel, THINKING_LEVELS } from "../../lib/thinking";
import { selectActiveSession, useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { modelSupportsThinking, resolveModelDisplay } from "../../v2/composer-menus";
import { MODEL_PICKER_FOCUS_EVENT } from "../../v2/conversation/BiosafetyFallbackBanner";
import { ActionChip, PopoverCard, V2Button } from "../../v2/primitives";
import { WarningIcon } from "../icons";
import { ModelPicker } from "./ModelPicker";
import { PermissionPicker } from "./PermissionPicker";
import { ThinkingPicker } from "./ThinkingPicker";

function RunConfigMenu({ menuId, openDown }: { menuId: string; openDown: boolean }) {
	const t = useT();
	return (
		<div
			id={menuId}
			role="menu"
			className={`run-config-menu absolute right-0 z-30 w-64 rounded-xl border border-border bg-surface p-2 shadow-pop ${
				openDown ? "top-full mt-2 origin-top-right" : "bottom-full mb-2 origin-bottom-right"
			}`}
		>
			<p className="px-3 pt-1 pb-1 text-[11px] text-ink-faint">{t("composer.config.runConfig")}</p>
			<div className="run-config-row" data-hint={t("composer.config.modelHint")}>
				<ModelPicker row={t("composer.config.model")} />
			</div>
			<div className="run-config-row" data-hint={t("composer.config.effortHint")}>
				<ThinkingPicker row={t("composer.config.effort")} />
			</div>
			<div className="my-1 h-px bg-border" />
			<div className="run-config-row" data-hint={t("composer.config.permissionHint")}>
				<PermissionPicker row={t("composer.config.permission")} />
			</div>
		</div>
	);
}

function useModelPickerFocus(
	ref: React.RefObject<HTMLDivElement | null>,
	setOpenDown: (v: boolean) => void,
	setOpen: (v: boolean) => void,
) {
	useEffect(() => {
		const onFocusPicker = () => {
			if (ref.current) {
				setOpenDown(window.innerHeight - ref.current.getBoundingClientRect().bottom >= 210);
			}
			setOpen(true);
			ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
		};
		window.addEventListener(MODEL_PICKER_FOCUS_EVENT, onFocusPicker);
		return () => window.removeEventListener(MODEL_PICKER_FOCUS_EVENT, onFocusPicker);
	}, [ref, setOpenDown, setOpen]);
}

function useDismissOnOutside(
	open: boolean,
	ref: React.RefObject<HTMLDivElement | null>,
	setOpen: (v: boolean) => void,
) {
	useEffect(() => {
		if (!open) return;
		const onPointerDown = (e: PointerEvent) => {
			if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") setOpen(false);
		};
		window.addEventListener("pointerdown", onPointerDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("pointerdown", onPointerDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [open, ref, setOpen]);
}

function useRunConfigSummary() {
	const t = useT();
	const models = useSessionsStore((s) => s.models);
	const currentModel = useSessionsStore((s) => s.currentModel);
	const globalThinking = useSessionsStore((s) => s.thinkingLevel);
	const activeSession = useSessionsStore(selectActiveSession);
	const fullAccess = useSessionsStore((s) => s.permissionModes[s.activeSessionId ?? ""] === "fullAccess");
	const effective = activeSession?.model ?? currentModel;
	const { model, label: modelLabel, missing } = resolveModelDisplay(effective, models, t);
	const showThinking = !missing && modelSupportsThinking(model);
	const supported = model?.thinkingLevels?.length ? model.thinkingLevels : [...THINKING_LEVELS];
	const level = clampThinkingLevel(activeSession?.thinkingLevel ?? globalThinking, supported);
	const levelText = (THINKING_LEVELS as readonly string[]).includes(level)
		? t(`thinkingLevels.${level as (typeof THINKING_LEVELS)[number]}`)
		: level;
	return { modelLabel, levelText, showThinking, missing, hasModels: models.length > 0, fullAccess };
}

function NoModelsGuidePopover({
	open,
	onOpenChange,
	anchorName,
	openDown,
}: {
	open: boolean;
	onOpenChange: (v: boolean) => void;
	anchorName: string;
	openDown: boolean;
}) {
	const t = useT();
	return (
		<PopoverCard
			open={open}
			onOpenChange={onOpenChange}
			anchorName={anchorName}
			placement={openDown ? "bottom-end" : "top-end"}
			ariaLabel={t("composer.noModelPopoverTitle")}
			className="w-64"
			testId="run-config-empty-popover"
		>
			<div className="flex flex-col gap-2">
				<p className="m-0 text-xs font-medium text-ink">{t("composer.noModelPopoverTitle")}</p>
				<p className="m-0 text-xs leading-relaxed text-ink-dim">{t("composer.noModelPopoverBody")}</p>
				<div className="flex justify-end pt-1">
					<V2Button
						size="xs"
						variant="primary"
						data-testid="run-config-configure-btn"
						onClick={() => {
							onOpenChange(false);
							useSettingsStore.getState().openWith("models");
						}}
					>
						{t("composer.goToSettings")}
					</V2Button>
				</div>
			</div>
		</PopoverCard>
	);
}

/**
 * 合并的「模型 · 强度」按钮（ClawsGO 式）：底栏只占一个 pill，点开是菜单，
 * 每行向右展开原有的选择列表（ModelPicker / ThinkingPicker 的 row 变体，逻辑不复制）。
 */
export function RunConfigPicker() {
	const t = useT();
	const [open, setOpen] = useState(false);
	const [openDown, setOpenDown] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	const menuId = useId();
	const anchorName = `--run-config-${menuId.replaceAll(/[^a-zA-Z0-9_-]/g, "")}`;
	const { modelLabel, levelText, showThinking, missing, hasModels, fullAccess } = useRunConfigSummary();

	useDismissOnOutside(open, ref, setOpen);
	useModelPickerFocus(ref, setOpenDown, setOpen);

	const toggle = () => {
		setOpen((v) => {
			if (!v && ref.current) {
				setOpenDown(window.innerHeight - ref.current.getBoundingClientRect().bottom >= 210);
			}
			return !v;
		});
	};

	const chipIcon = fullAccess ? (
		<WarningIcon size={12} className="shrink-0 text-warn" aria-label={t("composer.permissionFullAccess")} />
	) : missing ? (
		<span
			className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-warn"
			aria-hidden="true"
			data-testid="run-config-model-warn"
		/>
	) : undefined;

	return (
		<div ref={ref} className="relative flex min-w-0 items-center gap-1" data-testid="run-config-picker">
			<ActionChip
				className="max-w-[260px]"
				style={{ anchorName } as CSSProperties}
				active={open}
				onClick={toggle}
				aria-expanded={open}
				aria-controls={hasModels ? menuId : undefined}
				aria-haspopup={hasModels ? "menu" : "dialog"}
				title={t("composer.modelGroupHint")}
				icon={chipIcon}
				label={
					<>
						<span className="truncate text-ink-2">{modelLabel}</span>
						{showThinking && (
							<>
								<span aria-hidden="true">·</span>
								<span className="shrink-0">{levelText}</span>
							</>
						)}
					</>
				}
				caret
			/>
			{open &&
				(hasModels ? (
					<RunConfigMenu menuId={menuId} openDown={openDown} />
				) : (
					<NoModelsGuidePopover
						open={open}
						onOpenChange={setOpen}
						anchorName={anchorName}
						openDown={openDown}
					/>
				))}
		</div>
	);
}
