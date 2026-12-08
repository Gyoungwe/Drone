import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { create } from "zustand";
import { useDialogLayer } from "./dialog-stack";
import { hideManualPopover, showManualPopover } from "./popover-layer";

export interface ContextMenuItem {
	id: string;
	label: string;
	/** 第二行说明（如权限档位的含义）；不传 = 单行 */
	hint?: string;
	danger?: boolean;
	disabled?: boolean;
	checked?: boolean;
	onSelect: () => void;
}
export type ContextMenuGroups = ContextMenuItem[][];

interface PromptRequest {
	title: string;
	initial: string;
	confirmLabel: string;
	onSubmit: (value: string) => void;
}

interface ContextMenuStore {
	menu: { x: number; y: number; anchorTop?: number; groups: ContextMenuGroups } | null;
	prompt: PromptRequest | null;
	open: (x: number, y: number, groups: ContextMenuGroups, anchorTop?: number) => void;
	close: () => void;
	askText: (request: PromptRequest) => void;
	closePrompt: () => void;
}

export const useContextMenuStore = create<ContextMenuStore>((set) => ({
	menu: null,
	prompt: null,
	open: (x, y, groups, anchorTop) =>
		set({ menu: { x, y, anchorTop, groups: groups.filter((g) => g.length > 0) } }),
	close: () => set({ menu: null }),
	askText: (prompt) => set({ prompt, menu: null }),
	closePrompt: () => set({ prompt: null }),
}));

/** onContextMenu 处理器工厂：阻止系统菜单，在鼠标位置打开。 */
export function contextMenuHandler(build: () => ContextMenuGroups) {
	return (event: {
		preventDefault: () => void;
		stopPropagation: () => void;
		clientX: number;
		clientY: number;
	}) => {
		event.preventDefault();
		event.stopPropagation();
		useContextMenuStore.getState().open(event.clientX, event.clientY, build());
	};
}

function useContextMenuLifecycle(
	ref: RefObject<HTMLDivElement | null>,
	x: number,
	y: number,
	anchorTop: number | undefined,
	groups: ContextMenuGroups,
	onClose: () => void,
) {
	const [pos, setPos] = useState({ x, y });
	useDialogLayer(onClose);
	// 贴边翻转：菜单不超出窗口，窄屏或贴近底部导航栏时自动向上展开
	useLayoutEffect(() => {
		void groups;
		const el = ref.current;
		if (!el || typeof window === "undefined") return;
		showManualPopover(el);
		const r = el.getBoundingClientRect();
		const marginX = window.innerWidth < 768 ? 12 : 4;
		const tabBar = document.querySelector(".v2-m-tabbar");
		const tabBarTop = tabBar ? tabBar.getBoundingClientRect().top : 0;
		const bottomLimit = tabBarTop > 0 ? tabBarTop - 8 : window.innerHeight - 4;
		const nextX = Math.max(marginX, Math.min(x, window.innerWidth - r.width - marginX));
		const overflowsBottom = y + r.height > bottomLimit;
		const nextY =
			overflowsBottom && anchorTop !== undefined
				? Math.max(8, anchorTop - r.height - 8)
				: Math.max(4, Math.min(y, bottomLimit - r.height));
		setPos({ x: nextX, y: nextY });
	}, [x, y, anchorTop, groups, ref]);
	useEffect(() => {
		const el = ref.current;
		showManualPopover(el);
		el?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus();
		const onDown = (e: PointerEvent) => {
			if (ref.current && !ref.current.contains(e.target as Node)) onClose();
		};
		window.addEventListener("pointerdown", onDown, true);
		window.addEventListener("blur", onClose);
		return () => {
			window.removeEventListener("pointerdown", onDown, true);
			window.removeEventListener("blur", onClose);
			hideManualPopover(el);
		};
	}, [onClose, ref]);
	return pos;
}

export function ContextMenuView({
	x,
	y,
	anchorTop,
	groups,
	onClose,
}: {
	x: number;
	y: number;
	anchorTop?: number;
	groups: ContextMenuGroups;
	onClose: () => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const pos = useContextMenuLifecycle(ref, x, y, anchorTop, groups, onClose);
	return (
		<div
			ref={ref}
			popover="manual"
			className="context-menu"
			role="menu"
			data-testid="context-menu"
			style={{ left: pos.x, top: pos.y }}
			onKeyDown={(e) => {
				if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
				e.preventDefault();
				const buttons = [
					...(ref.current?.querySelectorAll<HTMLButtonElement>("button:not([disabled])") ?? []),
				];
				const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
				buttons[(i + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
			}}
		>
			{groups.map((group, gi) => (
				<div key={group[0]?.id ?? gi} className="context-menu-group">
					{group.map((item) => (
						<button
							key={item.id}
							type="button"
							role="menuitem"
							data-action={item.id}
							disabled={item.disabled}
							className={`context-menu-item${item.danger ? " danger" : ""}`}
							onClick={() => {
								onClose();
								item.onSelect();
							}}
						>
							<span className="context-menu-label">
								{item.label}
								{item.hint && <small className="context-menu-hint">{item.hint}</small>}
							</span>
							{item.checked && <span aria-hidden>✓</span>}
						</button>
					))}
				</div>
			))}
		</div>
	);
}
