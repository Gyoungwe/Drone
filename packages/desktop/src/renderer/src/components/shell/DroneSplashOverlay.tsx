import { type RefObject, useEffect, useRef, useState } from "react";
import { WordmarkLockup } from "../ui/WordmarkLockup";
import type { MilestoneLabel } from "./splash/draw-milestones";
import { resolveSplashPalette } from "./splash/palette";
import { renderSplashFrame } from "./splash/render";
import { SPLASH_FADE_MS, splashDurations, startSplashTimeline } from "./splash/timeline";

/** 启动动画文案（由调用方按语言提供；地标文案按 蒲公英 / 野花 / 嫩枝 / 麦穗 顺序） */
export interface SplashCopy {
	ariaLabel: string;
	eyebrow: string;
	title: string;
	subtitle: string;
	milestones: readonly MilestoneLabel[];
}

export interface DroneSplashOverlayProps {
	copy: SplashCopy;
	visible?: boolean;
	/** 日常热启动极速模式（1.5s；默认 3.6s） */
	fast?: boolean;
	/** 自定义巡航时长（覆盖 fast） */
	durationMs?: number;
	/** 真实启动进度 0..1；给值后以阻尼插值逼近它，代替内部计时 */
	externalProgress?: number;
	/** 100% 后停留（默认 480 / 极速 240） */
	holdAfterCompleteMs?: number;
	/** 顶部留出的高度（保留 40px 标签栏 / 拖动条；0 = 全窗口） */
	insetTopPx?: number;
	/** 跳过：不再停留，立即淡出 */
	skip?: boolean;
	/** 淡出结束后回调，调用方据此卸载 */
	onComplete?: () => void;
	className?: string;
}

const prefersReducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** 画布尺寸（DPR 上限 2）+ 主题切换重取色板；返回当前绘制上下文的读取器与清理函数 */
function attachCanvas(
	canvas: HTMLCanvasElement,
	stage: HTMLElement,
	ctx: CanvasRenderingContext2D,
	redraw: () => void,
) {
	const view = { w: 860, h: 290, c: resolveSplashPalette() };
	const resize = () => {
		const rect = stage.getBoundingClientRect();
		view.w = Math.max(320, rect.width || 860);
		view.h = Math.max(240, rect.height || 290);
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		canvas.width = Math.round(view.w * dpr);
		canvas.height = Math.round(view.h * dpr);
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
	};
	resize();
	const ro = new ResizeObserver(() => {
		resize();
		redraw();
	});
	ro.observe(stage);
	const mo = new MutationObserver(() => {
		view.c = resolveSplashPalette();
		redraw();
	});
	mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
	return {
		frame: () => ({ ctx, w: view.w, h: view.h, c: view.c }),
		detach: () => {
			ro.disconnect();
			mo.disconnect();
		},
	};
}

function useSplashLoop(
	props: DroneSplashOverlayProps,
	refs: {
		stage: RefObject<HTMLDivElement | null>;
		canvas: RefObject<HTMLCanvasElement | null>;
		pct: RefObject<HTMLDivElement | null>;
	},
	onPhase: (phase: "done" | "fading") => void,
) {
	const live = useRef(props);
	live.current = props;
	const { visible = true, fast = false, durationMs, holdAfterCompleteMs } = props;
	useEffect(() => {
		const canvas = refs.canvas.current;
		const stage = refs.stage.current;
		const ctx = canvas?.getContext("2d");
		if (!visible || !canvas || !stage || !ctx) return;
		const last = { progress: 0, now: performance.now() };
		const draw = () => renderSplashFrame(view.frame(), last.progress, last.now, live.current.copy.milestones);
		const view = attachCanvas(canvas, stage, ctx, draw);
		const durations = splashDurations({
			fast,
			reducedMotion: prefersReducedMotion(),
			durationMs,
			holdMs: holdAfterCompleteMs,
		});
		const stop = startSplashTimeline({
			...durations,
			getExternal: () => live.current.externalProgress,
			isSkipped: () => live.current.skip === true,
			onFrame: (progress, now) => {
				Object.assign(last, { progress, now });
				draw();
				if (refs.pct.current) refs.pct.current.textContent = `${Math.round(progress * 100)}%`;
				if (progress >= 0.99) onPhase("done");
			},
			onFadeStart: () => onPhase("fading"),
			onComplete: () => live.current.onComplete?.(),
			clock: {
				now: () => performance.now(),
				raf: (cb) => requestAnimationFrame(cb),
				cancelRaf: (id) => cancelAnimationFrame(id),
				setTimer: (cb, ms) => setTimeout(cb, ms),
				clearTimer: (id) => clearTimeout(id),
			},
		});
		return () => {
			stop();
			view.detach();
		};
	}, [visible, fast, durationMs, holdAfterCompleteMs, refs, onPhase]);
}

/**
 * Drone 启动动画（docs/design/splash.md）：顶部品牌锁字 · 中央地平线画布 · 底部等宽百分比读数。
 * 画布逐帧绘制（自然地平线、流光进度、四个科研地标、昆虫编队），文字层由 React 渲染。
 */
export function DroneSplashOverlay(props: DroneSplashOverlayProps) {
	const { copy, visible = true, insetTopPx = 0, className = "" } = props;
	const stage = useRef<HTMLDivElement | null>(null);
	const canvas = useRef<HTMLCanvasElement | null>(null);
	const pct = useRef<HTMLDivElement | null>(null);
	const [refs] = useState(() => ({ stage, canvas, pct }));
	const [phase, setPhase] = useState<"playing" | "done" | "fading">("playing");
	const [onPhase] = useState(
		() => (next: "done" | "fading") => setPhase((cur) => (cur === "fading" ? cur : next)),
	);
	useSplashLoop(props, refs, onPhase);
	if (!visible) return null;
	return (
		<section
			aria-label={copy.ariaLabel}
			data-testid="drone-splash"
			data-phase={phase}
			style={{ top: `${insetTopPx}px`, transitionDuration: `${SPLASH_FADE_MS}ms` }}
			className={`fixed inset-x-0 bottom-0 z-50 flex select-none flex-col items-center justify-between bg-canvas px-5 pt-6 pb-5 text-ink transition-opacity ease-(--ease-editorial) ${
				phase === "fading" ? "pointer-events-none opacity-0" : "opacity-100"
			} ${className}`}
		>
			<WordmarkLockup
				eyebrow={copy.eyebrow}
				title={copy.title}
				subtitle={copy.subtitle}
				status={phase === "playing" ? "loading" : "done"}
			/>
			<div ref={stage} className="relative mt-1 min-h-[270px] w-full flex-1">
				<canvas ref={canvas} className="block h-full w-full" />
			</div>
			<div
				ref={pct}
				className={`shrink-0 text-center font-mono text-[12px] leading-[18px] tracking-[0.04em] tabular-nums transition-colors duration-200 ${
					phase === "playing" ? "text-ink-dim" : "text-ink"
				}`}
			>
				0%
			</div>
		</section>
	);
}
