import { type CSSProperties, type RefObject, useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import { selectActiveSession, useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { resolveModelDisplay } from "../../v2/composer-menus";
import { PopoverCard, V2Button } from "../../v2/primitives";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon } from "../icons";

/** 点击外部或按 Escape 时关闭输入框弹层（供 ModelPicker / ThinkingPicker 共享）。 */
export function useComposerPopoverDismiss(
	ref: RefObject<HTMLElement | null>,
	open: boolean,
	onClose: () => void,
): void {
	useEffect(() => {
		if (!open) return;
		const onPointerDown = (e: PointerEvent) => {
			if (ref.current && !ref.current.contains(e.target as Node)) onClose();
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("pointerdown", onPointerDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("pointerdown", onPointerDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [open, ref, onClose]);
}

function EmptyModelPopover({
	open,
	onOpenChange,
	anchorName,
	row,
	onConfigure,
}: {
	open: boolean;
	onOpenChange: (v: boolean) => void;
	anchorName: string;
	row?: string;
	onConfigure: () => void;
}) {
	const t = useT();
	return (
		<PopoverCard
			open={open}
			onOpenChange={onOpenChange}
			anchorName={anchorName}
			placement={row ? "bottom-end" : "top-start"}
			ariaLabel={t("composer.noModelPopoverTitle")}
			className="w-64"
			testId="model-picker-empty-popover"
		>
			<div className="flex flex-col gap-2">
				<p className="m-0 text-xs font-medium text-ink">{t("composer.noModelPopoverTitle")}</p>
				<p className="m-0 text-xs leading-relaxed text-ink-dim">{t("composer.noModelPopoverBody")}</p>
				<div className="flex justify-end pt-1">
					<V2Button
						size="xs"
						variant="primary"
						onClick={onConfigure}
						data-testid="model-picker-configure-btn"
					>
						{t("composer.goToSettings")}
					</V2Button>
				</div>
			</div>
		</PopoverCard>
	);
}

type ModelOption = ReturnType<typeof useSessionsStore.getState>["models"][number];

function groupModels(models: readonly ModelOption[]): { name: string; items: ModelOption[] }[] {
	const map = new Map<string, { name: string; items: ModelOption[] }>();
	for (const m of models) {
		const group = map.get(m.provider);
		if (group) group.items.push(m);
		else map.set(m.provider, { name: m.providerName || m.provider, items: [m] });
	}
	return Array.from(map.values());
}

function ModelListDropdown({
	groups,
	effective,
	row,
	onPick,
}: {
	groups: { name: string; items: ModelOption[] }[];
	effective: { provider: string; modelId: string } | null;
	row?: string;
	onPick: (provider: string, id: string) => void;
}) {
	return (
		<div
			className={`absolute ${row ? "left-full bottom-0 ml-2 z-40" : "bottom-full left-0 z-30 mb-1"} max-h-72 w-72 overflow-y-auto rounded-xl border border-border bg-surface p-1 shadow-pop`}
		>
			{groups.map((group) => (
				<div key={group.name}>
					<div className="px-2 pt-2 pb-1 text-[11px] font-medium tracking-wide text-ink-faint uppercase">
						{group.name}
					</div>
					{group.items.map((m) => {
						const selected = effective?.provider === m.provider && effective.modelId === m.id;
						return (
							<button
								key={`${m.provider}/${m.id}`}
								type="button"
								className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-2 text-left text-xs transition-colors ${
									selected ? "bg-hover text-ink" : "text-ink-2 hover:bg-hover"
								}`}
								onClick={() => onPick(m.provider, m.id)}
							>
								<span className="truncate">{m.label}</span>
								{selected && <CheckIcon size={12} />}
							</button>
						);
					})}
				</div>
			))}
		</div>
	);
}

/** 输入框模型快速切换：chip 按钮 + 向上弹出分组列表（只显示已配置 provider，参考 codex/opencode） */
export function ModelPicker({ row }: { row?: string } = {}) {
	const t = useT();
	const models = useSessionsStore((s) => s.models);
	const currentModel = useSessionsStore((s) => s.currentModel);
	const activeSession = useSessionsStore(selectActiveSession);
	const setCurrentModel = useSessionsStore((s) => s.setCurrentModel);
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	const rawId = useId();
	const anchorName = `--model-picker-${rawId.replaceAll(/[^a-zA-Z0-9_-]/g, "")}`;

	useComposerPopoverDismiss(ref, open, () => setOpen(false));

	// 每个会话独立持有模型：优先显示当前会话的模型，未设置（内存/旧会话）回退全局默认
	const effective = activeSession?.model ?? currentModel;
	const { label, missing } = useMemo(() => resolveModelDisplay(effective, models, t), [effective, models, t]);

	const groups = useMemo(() => groupModels(models), [models]);

	const openModelSettings = () => {
		setOpen(false);
		useSettingsStore.getState().openWith("models");
	};

	const warnDot = missing ? (
		<span
			className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-warn"
			aria-hidden="true"
			data-testid="model-picker-warn-dot"
		/>
	) : null;

	return (
		<div ref={ref} className={row ? "relative w-full" : "relative"}>
			<button
				type="button"
				style={{ anchorName } as CSSProperties}
				className={
					row
						? "flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-[13px] text-ink transition-colors hover:bg-hover disabled:opacity-50"
						: "flex max-w-[160px] items-center gap-2 rounded-lg px-2 py-1 text-xs text-ink-dim transition-colors hover:bg-hover hover:text-ink"
				}
				onClick={() => setOpen((v) => !v)}
			>
				{row ? (
					<>
						<span className="shrink-0 whitespace-nowrap">{row}</span>
						<span className="flex min-w-0 items-center gap-2 text-ink-dim">
							{warnDot}
							<span className="truncate">{label}</span>
							<ChevronRightIcon size={12} className="shrink-0" />
						</span>
					</>
				) : (
					<>
						{warnDot}
						<span className="truncate">{label}</span>
						<ChevronDownIcon className={open ? "rotate-180 transition-transform" : "transition-transform"} />
					</>
				)}
			</button>
			{open && groups.length === 0 && (
				<EmptyModelPopover
					open={open}
					onOpenChange={setOpen}
					anchorName={anchorName}
					row={row}
					onConfigure={openModelSettings}
				/>
			)}
			{open && groups.length > 0 && (
				<ModelListDropdown
					groups={groups}
					effective={effective}
					row={row}
					onPick={(provider, id) => {
						void setCurrentModel(provider, id);
						setOpen(false);
					}}
				/>
			)}
		</div>
	);
}
