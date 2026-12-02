/**
 * 开屏动画控制：零强制延迟（就绪即立刻收场）、可关闭（外观设置开关）、可点/按 Esc 即刻跳过。
 * 样式 = styles/splash.css（「准星锁定」≈0.9s）；DOM = splash-dom.ts 首帧前按需生成。新旧界面共用。
 */

export const SPLASH_DISABLED_KEY = "drone.splash.disabled";
const PLAYED_KEY = "pi-splash-played";
/** 总时长上限：就绪更早则更早收场；后端再慢也不超过 1.2s 遮挡窗口 */
export const SPLASH_MAX_MS = 1200;
/** 淡出时长（与 splash.css 的 transition 同步） */
export const SPLASH_EXIT_MS = 220;
export const SPLASH_EXIT_MS_REDUCED = 120;

const state: {
	finished: boolean;
	fallbackTimer: number | null;
	cleanupDismiss: (() => void) | null;
} = {
	finished: false,
	fallbackTimer: null,
	cleanupDismiss: null,
};

export function isSplashEnabled(): boolean {
	try {
		return localStorage.getItem(SPLASH_DISABLED_KEY) !== "1";
	} catch {
		return true;
	}
}

export function setSplashEnabled(enabled: boolean): void {
	try {
		if (enabled) localStorage.removeItem(SPLASH_DISABLED_KEY);
		else localStorage.setItem(SPLASH_DISABLED_KEY, "1");
	} catch {
		// 存储不可用时静默降级
	}
}

function markPlayed(): void {
	try {
		sessionStorage.setItem(PLAYED_KEY, "1");
	} catch {
		// sessionStorage 不可用时静默失败
	}
}

function alreadyPlayed(): boolean {
	try {
		return sessionStorage.getItem(PLAYED_KEY) === "1";
	} catch {
		return false;
	}
}

function removeSplash(): void {
	state.cleanupDismiss?.();
	state.cleanupDismiss = null;
	document.getElementById("splash")?.remove();
}

/** 仅用于测试重置模块级状态 */
export function _resetSplashStateForTest(): void {
	state.finished = false;
	if (state.fallbackTimer !== null) {
		window.clearTimeout(state.fallbackTimer);
		state.fallbackTimer = null;
	}
	state.cleanupDismiss?.();
	state.cleanupDismiss = null;
}

/** 模块加载即调用：若关闭或同次运行已播过则零等待跳过；否则挂兜底定时器与点击/Esc 即刻跳过 */
export function initSplash(): void {
	if (!isSplashEnabled() || alreadyPlayed()) {
		state.finished = true;
		document.documentElement.dataset.appReady = "true";
		removeSplash();
		return;
	}
	const splash = document.getElementById("splash");
	const onClick = () => finishSplash();
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Escape") finishSplash();
	};
	splash?.addEventListener("click", onClick, { once: true });
	window.addEventListener("keydown", onKeyDown);
	state.cleanupDismiss = () => {
		splash?.removeEventListener("click", onClick);
		window.removeEventListener("keydown", onKeyDown);
	};
	state.fallbackTimer = window.setTimeout(finishSplash, SPLASH_MAX_MS);
}

/** 应用就绪后调用（幂等）：零人工延迟，立刻触发轻淡出并移除 DOM */
export function finishSplash(): void {
	if (state.finished) return;
	state.finished = true;
	if (state.fallbackTimer !== null) {
		window.clearTimeout(state.fallbackTimer);
		state.fallbackTimer = null;
	}
	markPlayed();
	document.documentElement.dataset.appReady = "true";
	const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
	window.setTimeout(removeSplash, reduced ? SPLASH_EXIT_MS_REDUCED : SPLASH_EXIT_MS);
}
