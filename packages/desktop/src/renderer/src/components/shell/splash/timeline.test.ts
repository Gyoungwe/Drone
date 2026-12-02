import { describe, expect, it, vi } from "vitest";
import { easedProgress, SPLASH_FADE_MS, splashDurations, startSplashTimeline } from "./timeline";

/** 可控时钟：rAF 每 16ms 一帧，setTimeout 按虚拟时间触发 */
function fakeClock() {
	const state = {
		now: 0,
		frames: [] as ((t: number) => void)[],
		timers: [] as { at: number; cb: () => void }[],
	};
	const clock = {
		now: () => state.now,
		raf: (cb: (t: number) => void) => state.frames.push(cb),
		cancelRaf: () => {
			state.frames = [];
		},
		setTimer: (cb: () => void, ms: number) => {
			state.timers.push({ at: state.now + ms, cb });
			return setTimeout(() => undefined, 0);
		},
		clearTimer: () => {
			state.timers = [];
		},
	};
	const advance = (ms: number) => {
		const end = state.now + ms;
		while (state.now < end) {
			state.now = Math.min(end, state.now + 16);
			const due = state.timers.filter((t) => t.at <= state.now);
			state.timers = state.timers.filter((t) => t.at > state.now);
			for (const t of due) t.cb();
			const frames = state.frames;
			state.frames = [];
			for (const f of frames) f(state.now);
		}
	};
	return { clock, advance };
}

function run(opts: {
	durationMs?: number;
	holdMs?: number;
	external?: () => number | undefined;
	skip?: () => boolean;
}) {
	const { clock, advance } = fakeClock();
	const calls = { progress: [] as number[], fade: vi.fn(), complete: vi.fn() };
	const stop = startSplashTimeline({
		durationMs: opts.durationMs ?? 1500,
		holdMs: opts.holdMs ?? 240,
		getExternal: opts.external ?? (() => undefined),
		isSkipped: opts.skip ?? (() => false),
		onFrame: (p) => calls.progress.push(p),
		onFadeStart: calls.fade,
		onComplete: calls.complete,
		clock,
	});
	return { calls, advance, stop };
}

describe("splashDurations", () => {
	it("plays 3.6s in full, 1.5s fast, 450ms with reduced motion", () => {
		expect(splashDurations({ fast: false, reducedMotion: false })).toEqual({ durationMs: 3600, holdMs: 480 });
		expect(splashDurations({ fast: true, reducedMotion: false })).toEqual({ durationMs: 1500, holdMs: 240 });
		expect(splashDurations({ fast: false, reducedMotion: true })).toEqual({ durationMs: 450, holdMs: 240 });
	});
});

describe("startSplashTimeline", () => {
	it("eases to 100%, holds, then fades and completes", () => {
		const { calls, advance } = run({});
		advance(1500);
		expect(calls.progress.at(-1)).toBeCloseTo(1, 2);
		expect(calls.fade).not.toHaveBeenCalled();
		advance(240);
		expect(calls.fade).toHaveBeenCalledTimes(1);
		expect(calls.complete).not.toHaveBeenCalled();
		advance(SPLASH_FADE_MS);
		expect(calls.complete).toHaveBeenCalledTimes(1);
	});

	it("skipping fades immediately without the 100% hold", () => {
		const skipped = { value: false };
		const { calls, advance } = run({ skip: () => skipped.value });
		advance(200);
		skipped.value = true;
		advance(32);
		expect(calls.fade).toHaveBeenCalledTimes(1);
		expect(calls.progress.at(-1)).toBeLessThan(0.5);
		advance(SPLASH_FADE_MS);
		expect(calls.complete).toHaveBeenCalledTimes(1);
	});

	it("follows external progress with damping and only finishes once it reaches 1", () => {
		const target = { value: 0.5 };
		const { calls, advance } = run({ external: () => target.value });
		advance(2000);
		expect(calls.progress.at(-1)).toBeCloseTo(0.5, 2);
		expect(calls.fade).not.toHaveBeenCalled();
		target.value = 1;
		advance(1000 + 240);
		expect(calls.fade).toHaveBeenCalledTimes(1);
	});

	it("stop() cancels frames and pending timers", () => {
		const { calls, advance, stop } = run({});
		advance(1600);
		stop();
		advance(2000);
		expect(calls.fade).not.toHaveBeenCalled();
		expect(calls.complete).not.toHaveBeenCalled();
	});
});

describe("easedProgress", () => {
	it("is clamped and symmetric around the midpoint", () => {
		expect(easedProgress(-1)).toBe(0);
		expect(easedProgress(0.5)).toBeCloseTo(0.5);
		expect(easedProgress(2)).toBe(1);
	});
});
