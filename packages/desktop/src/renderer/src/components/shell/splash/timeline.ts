import { clamp } from "./scene";

/** 淡出时长，与组件 transition（450ms, --ease-editorial）同步 */
export const SPLASH_FADE_MS = 450;

/** 模式时长（docs/design/splash.md §4）：首次 3600 / 极速 1500 / 减弱动态 450；100% 停留 480 / 240 */
export function splashDurations(opts: {
	fast: boolean;
	reducedMotion: boolean;
	durationMs?: number;
	holdMs?: number;
}) {
	const durationMs = opts.reducedMotion ? 450 : (opts.durationMs ?? (opts.fast ? 1500 : 3600));
	const holdMs = opts.holdMs ?? (opts.fast || opts.reducedMotion ? 240 : 480);
	return { durationMs, holdMs };
}

/** 计时模式的进度曲线：easeInOutQuad */
export function easedProgress(raw: number): number {
	const r = clamp(raw, 0, 1);
	return r < 0.5 ? 2 * r * r : 1 - (-2 * r + 2) ** 2 / 2;
}

export interface SplashTimelineOptions {
	durationMs: number;
	holdMs: number;
	/** 外部真实进度（0..1）；有值时以 0.14 阻尼平滑逼近，代替内部计时 */
	getExternal: () => number | undefined;
	/** 点击 / Esc 跳过：不再停留，直接淡出 */
	isSkipped: () => boolean;
	onFrame: (progress: number, nowMs: number) => void;
	onFadeStart: () => void;
	onComplete: () => void;
	clock: {
		now: () => number;
		raf: (cb: (t: number) => void) => number;
		cancelRaf: (id: number) => void;
		setTimer: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
		clearTimer: (id: ReturnType<typeof setTimeout>) => void;
	};
}

/**
 * 驱动一次启动动画：逐帧回调进度，到 100%（或被跳过）后停留 holdMs → 开始淡出 → 淡出结束回调。
 * 收尾阶段仍逐帧绘制（太阳、草叶、编队保持微动）。返回清理函数。
 */
export function startSplashTimeline(o: SplashTimelineOptions): () => void {
	const { clock } = o;
	const start = clock.now();
	const state = { progress: 0, finishing: false, raf: 0, timers: [] as ReturnType<typeof setTimeout>[] };

	const finish = (holdMs: number) => {
		if (state.finishing) return;
		state.finishing = true;
		state.timers.push(
			clock.setTimer(() => {
				o.onFadeStart();
				state.timers.push(clock.setTimer(o.onComplete, SPLASH_FADE_MS));
			}, holdMs),
		);
	};

	const tick = (t: number) => {
		const ext = o.getExternal();
		if (typeof ext === "number") {
			const target = clamp(ext, 0, 1);
			state.progress += (target - state.progress) * 0.14;
			if (Math.abs(target - state.progress) < 0.002) state.progress = target;
		} else {
			state.progress = easedProgress((t - start) / o.durationMs);
		}
		o.onFrame(state.progress, t);
		if (o.isSkipped()) finish(0);
		else if (state.progress >= 0.998) finish(o.holdMs);
		state.raf = clock.raf(tick);
	};
	state.raf = clock.raf(tick);

	return () => {
		clock.cancelRaf(state.raf);
		for (const id of state.timers) clock.clearTimer(id);
	};
}
