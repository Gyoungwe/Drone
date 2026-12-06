import { useEffect, useId, useRef, useState } from "react";
import { useT } from "../../i18n";
import { clampThinkingLevel, THINKING_LEVELS } from "../../lib/thinking";
import { useSessionsStore } from "../../stores/sessions";
import { MODEL_PICKER_FOCUS_EVENT } from "../../v2/conversation/BiosafetyFallbackBanner";
import { ActionChip } from "../../v2/primitives";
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
	triggerRef: React.RefObject<HTMLButtonElement | null>,
	setOpenDown: (v: boolean) => void,
	setOpen: (v: boolean) => void,
) {
	useEffect(() => {
		const onFocusPicker = () => {
			if (ref.current) {
				setOpenDown(window.innerHeight - ref.current.getBoundingClientRect().bottom >= 210);
			}
			setOpen(true);
			triggerRef.current?.focus();
		};
		window.addEventListener(MODEL_PICKER_FOCUS_EVENT, onFocusPicker);
		return () => window.removeEventListener(MODEL_PICKER_FOCUS_EVENT, onFocusPicker);
	}, [ref, triggerRef, setOpenDown, setOpen]);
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
	const activeSession = useSessionsStore((s) => s.sessions.find((x) => x.sessionId === s.activeSessionId));
	const fullAccess = useSessionsStore((s) => s.permissionModes[s.activeSessionId ?? ""] === "fullAccess");
	const effective = activeSession?.model ?? currentModel;
	const model = effective
		? models.find((m) => m.provider === effective.provider && m.id === effective.modelId)
		: null;
	const modelLabel =
		model?.label ?? (effective ? `${effective.provider}/${effective.modelId}` : t("composer.modelDefault"));
	const supported = model?.thinkingLevels?.length ? model.thinkingLevels : [...THINKING_LEVELS];
	const level = clampThinkingLevel(activeSession?.thinkingLevel ?? globalThinking, supported);
	const levelText = (THINKING_LEVELS as readonly string[]).includes(level)
		? t(`thinkingLevels.${level as (typeof THINKING_LEVELS)[number]}`)
		: level;
	return { modelLabel, levelText, fullAccess };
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
	const triggerRef = useRef<HTMLButtonElement>(null);
	const menuId = useId();
	const { modelLabel, levelText, fullAccess } = useRunConfigSummary();

	useDismissOnOutside(open, ref, setOpen);
	useModelPickerFocus(ref, triggerRef, setOpenDown, setOpen);

	const toggle = () => {
		setOpen((v) => {
			if (!v && ref.current) {
				setOpenDown(window.innerHeight - ref.current.getBoundingClientRect().bottom >= 210);
			}
			return !v;
		});
	};

	return (
		<div ref={ref} className="relative flex min-w-0 items-center gap-1" data-testid="run-config-picker">
			<ActionChip
				className="max-w-[260px]"
				active={open}
				onClick={toggle}
				aria-expanded={open}
				aria-controls={menuId}
				aria-haspopup="menu"
				title={t("composer.modelGroupHint")}
				icon={
					fullAccess ? (
						<WarningIcon
							size={12}
							className="shrink-0 text-warn"
							aria-label={t("composer.permissionFullAccess")}
						/>
					) : undefined
				}
				label={
					<>
						<span className="truncate text-ink-2">{modelLabel}</span>
						<span aria-hidden="true">·</span>
						<span className="shrink-0">{levelText}</span>
					</>
				}
				caret
			/>
			{open && <RunConfigMenu menuId={menuId} openDown={openDown} />}
		</div>
	);
}
