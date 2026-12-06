import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import { selectActiveSession, useSessionsStore } from "../../stores/sessions";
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

/** 输入框模型快速切换：chip 按钮 + 向上弹出分组列表（只显示已配置 provider，参考 codex/opencode） */
export function ModelPicker({ row }: { row?: string } = {}) {
	const t = useT();
	const models = useSessionsStore((s) => s.models);
	const currentModel = useSessionsStore((s) => s.currentModel);
	const activeSession = useSessionsStore(selectActiveSession);
	const setCurrentModel = useSessionsStore((s) => s.setCurrentModel);
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);

	useComposerPopoverDismiss(ref, open, () => setOpen(false));

	// 每个会话独立持有模型：优先显示当前会话的模型，未设置（内存/旧会话）回退全局默认
	const effective = activeSession?.model ?? currentModel;
	const current = useMemo(
		() =>
			effective
				? (models.find((m) => m.provider === effective.provider && m.id === effective.modelId) ?? null)
				: null,
		[models, effective],
	);

	const groups = useMemo(() => {
		const map = new Map<string, { name: string; items: typeof models }>();
		for (const m of models) {
			const group = map.get(m.provider);
			if (group) {
				group.items.push(m);
			} else {
				map.set(m.provider, { name: m.providerName || m.provider, items: [m] });
			}
		}
		return Array.from(map.values());
	}, [models]);

	const label =
		current?.label ?? (effective ? `${effective.provider}/${effective.modelId}` : t("composer.modelDefault"));

	return (
		<div ref={ref} className={row ? "relative w-full" : "relative"}>
			<button
				type="button"
				className={
					row
						? "flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-[13px] text-ink transition-colors hover:bg-hover disabled:opacity-50"
						: "flex max-w-[160px] items-center gap-1 rounded-lg px-2 py-1 text-xs text-ink-dim transition-colors hover:bg-hover hover:text-ink"
				}
				onClick={() => setOpen((v) => !v)}
			>
				{row ? (
					<>
						<span>{row}</span>
						<span className="flex min-w-0 items-center gap-1 text-ink-dim">
							<span className="truncate">{label}</span>
							<ChevronRightIcon size={12} />
						</span>
					</>
				) : (
					<>
						<span className="truncate">{label}</span>
						<ChevronDownIcon className={open ? "rotate-180 transition-transform" : "transition-transform"} />
					</>
				)}
			</button>
			{open && (
				<div
					className={`absolute ${row ? "left-full bottom-0 ml-2 z-40" : "bottom-full left-0 z-30 mb-1"} max-h-72 w-72 overflow-y-auto rounded-xl border border-border bg-surface p-1 shadow-pop`}
				>
					{groups.length === 0 && (
						<div className="px-2 py-3 text-center text-xs text-ink-faint">
							{t("settings.providers.empty")}
						</div>
					)}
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
										onClick={() => {
											void setCurrentModel(m.provider, m.id);
											setOpen(false);
										}}
									>
										<span className="truncate">{m.label}</span>
										{selected && <CheckIcon size={12} />}
									</button>
								);
							})}
						</div>
					))}
				</div>
			)}
		</div>
	);
}
