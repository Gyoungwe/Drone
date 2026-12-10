import { type PointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import type { MinimapTurn } from "./message-window";
import "./session-minimap.css";

/** 仅当用户提问轮次 ≥ 3 时显示右侧 Minimap */
export const MINIMAP_MIN_TURNS = 3;

export interface SessionMinimapProps {
	turns: readonly MinimapTurn[];
	activeTurnIndex: number;
	onSelectTurn: (turn: MinimapTurn) => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
	if (!(target instanceof HTMLElement)) return false;
	const tag = target.tagName;
	if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
	return (
		target.isContentEditable || target.closest("[contenteditable]:not([contenteditable='false'])") !== null
	);
}

function hasOpenModal(): boolean {
	return document.querySelector("dialog[open], [role='dialog'][aria-modal='true']") !== null;
}

function clampTurnIndex(index: number, total: number): number {
	if (total <= 0) return 0;
	return Math.max(0, Math.min(total - 1, index));
}

function formatTurnTime(timestamp: number, language: string): string {
	return new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en-US", {
		hour: "2-digit",
		minute: "2-digit",
	}).format(new Date(timestamp));
}

function useMinimapKeyboard(
	visible: boolean,
	safeActive: number,
	total: number,
	selectByIndex: (index: number) => void,
): void {
	useEffect(() => {
		if (!visible) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
			if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
			if (isEditableTarget(event.target) || isEditableTarget(document.activeElement) || hasOpenModal())
				return;
			const delta = event.key === "ArrowUp" ? -1 : 1;
			const nextIndex = clampTurnIndex(safeActive + delta, total);
			if (nextIndex === safeActive) return;
			event.preventDefault();
			selectByIndex(nextIndex);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [visible, safeActive, total, selectByIndex]);
}

function MinimapPreview({ turn, index, total }: { turn: MinimapTurn; index: number; total: number }) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const previewPercent = total > 1 ? (index / (total - 1)) * 100 : 50;
	const date = new Date(turn.timestamp);
	const time = formatTurnTime(turn.timestamp, language);
	return (
		<div
			role="tooltip"
			data-testid="session-minimap-preview"
			className="session-minimap-preview"
			style={{ top: `${previewPercent}%` }}
		>
			<span className="session-minimap-preview-index">
				{t("message.minimap.turnLabel", { n: index + 1 })}
				{" · "}
				<time dateTime={date.toISOString()}>{time}</time>
			</span>
			<span className="session-minimap-preview-text">{turn.preview || t("message.minimap.emptyPrompt")}</span>
		</div>
	);
}

function useMinimapPointerDrag(
	total: number,
	selectByIndex: (index: number) => void,
	setHoveredIndex: (index: number | null) => void,
) {
	const trackRef = useRef<HTMLDivElement>(null);
	const draggingRef = useRef(false);
	const lastDragIndexRef = useRef<number | null>(null);
	const suppressNextClickRef = useRef(false);

	const indexFromClientY = useCallback(
		(clientY: number): number => {
			const track = trackRef.current;
			if (!track || total === 0) return 0;
			const rect = track.getBoundingClientRect();
			if (rect.height <= 0) return 0;
			const ratio = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
			return clampTurnIndex(Math.round(ratio * (total - 1)), total);
		},
		[total],
	);

	const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
		if (event.button !== 0 || total < MINIMAP_MIN_TURNS) return;
		draggingRef.current = true;
		suppressNextClickRef.current = true;
		event.currentTarget.setPointerCapture?.(event.pointerId);
		const idx = indexFromClientY(event.clientY);
		lastDragIndexRef.current = idx;
		setHoveredIndex(idx);
		selectByIndex(idx);
	};

	const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
		if (!draggingRef.current) return;
		const idx = indexFromClientY(event.clientY);
		setHoveredIndex(idx);
		if (idx !== lastDragIndexRef.current) {
			lastDragIndexRef.current = idx;
			selectByIndex(idx);
		}
	};

	const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
		if (!draggingRef.current) return;
		draggingRef.current = false;
		lastDragIndexRef.current = null;
		event.currentTarget.releasePointerCapture?.(event.pointerId);
	};

	return { trackRef, draggingRef, suppressNextClickRef, onPointerDown, onPointerMove, onPointerUp };
}

/**
 * 对话区右侧轻量会话 Minimap 导航条（Quiet Monochrome v2 细线美学）：
 * - 每条用户提问对应 1 条细线刻度，当前视口所在轮次语义墨色高亮；
 * - 悬停或键盘聚焦显示轮次序号与首行纯文本摘要；
 * - 支持点击、沿轨道拖拽定位，以及 Alt+ArrowUp / Alt+ArrowDown 快捷键切换轮次；
 * - 轮次 < 3、窄桌面窗 (< 960px) 与移动端自动隐藏，绝不遮挡正文。
 */
export function SessionMinimap({ turns, activeTurnIndex, onSelectTurn }: SessionMinimapProps) {
	const t = useT();
	const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
	const language = useI18nStore((s) => s.language);
	const total = turns.length;
	const visible = total >= MINIMAP_MIN_TURNS;
	const safeActive = clampTurnIndex(activeTurnIndex, total);

	const selectByIndex = useCallback(
		(index: number) => {
			const turn = turns[clampTurnIndex(index, turns.length)];
			if (turn) onSelectTurn(turn);
		},
		[turns, onSelectTurn],
	);

	useMinimapKeyboard(visible, safeActive, total, selectByIndex);
	const drag = useMinimapPointerDrag(total, selectByIndex, setHoveredIndex);

	if (!visible) return null;
	const previewTurn = hoveredIndex !== null ? turns[hoveredIndex] : null;

	return (
		<nav
			aria-label={t("message.minimap.navLabel")}
			data-testid="session-minimap"
			className="session-minimap"
			onMouseLeave={() => {
				if (!drag.draggingRef.current) setHoveredIndex(null);
			}}
		>
			<div
				ref={drag.trackRef}
				className="session-minimap-track"
				onPointerDown={drag.onPointerDown}
				onPointerMove={drag.onPointerMove}
				onPointerUp={drag.onPointerUp}
				onPointerCancel={drag.onPointerUp}
			>
				{turns.map((turn, idx) => {
					const isActive = idx === safeActive;
					const turnLabel = t("message.minimap.turnLabel", { n: idx + 1 });
					return (
						<button
							key={turn.rowKey}
							type="button"
							data-testid={`minimap-tick-${idx}`}
							aria-label={`${turnLabel}, ${formatTurnTime(turn.timestamp, language)}${turn.preview ? `: ${turn.preview}` : ""}`}
							aria-current={isActive ? "true" : undefined}
							className={`session-minimap-tick${isActive ? " is-active" : ""}${idx === hoveredIndex ? " is-hovered" : ""}`}
							onMouseEnter={() => setHoveredIndex(idx)}
							onFocus={() => setHoveredIndex(idx)}
							onBlur={() => setHoveredIndex((curr) => (curr === idx ? null : curr))}
							onClick={(event) => {
								event.stopPropagation();
								if (drag.suppressNextClickRef.current) {
									drag.suppressNextClickRef.current = false;
									return;
								}
								selectByIndex(idx);
							}}
						>
							<span className="session-minimap-bar" aria-hidden="true" />
						</button>
					);
				})}
			</div>
			{previewTurn && hoveredIndex !== null && (
				<MinimapPreview turn={previewTurn} index={hoveredIndex} total={total} />
			)}
		</nav>
	);
}
