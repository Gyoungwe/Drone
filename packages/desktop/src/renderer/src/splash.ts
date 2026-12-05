/**
 * 启动动画的播放策略（画面见 components/shell/DroneSplashOverlay.tsx）：
 * - 节奏偏好（设置 → 外观）：auto / full / fast / off，存 localStorage；
 * - auto：首次安装或版本更新后完整播放，其余启动走极速模式（记住上次完整播放时的版本）；
 * - 同一次运行只播一次（sessionStorage，刷新不重播）。
 */

/** 旧版「关闭开屏」开关；只读来迁移成 off */
export const SPLASH_DISABLED_KEY = "drone.splash.disabled";
export const SPLASH_PREF_KEY = "drone.splash.pref";
export const SPLASH_SEEN_VERSION_KEY = "drone.splash.seenVersion";
const PLAYED_KEY = "pi-splash-played";

export type SplashMode = "full" | "fast";
export type SplashPreference = "auto" | SplashMode | "off";
const PREFERENCES: ReadonlySet<SplashPreference> = new Set(["auto", "full", "fast", "off"]);

export function getSplashPreference(): SplashPreference {
	try {
		const stored = localStorage.getItem(SPLASH_PREF_KEY);
		if (PREFERENCES.has(stored as SplashPreference)) return stored as SplashPreference;
		return localStorage.getItem(SPLASH_DISABLED_KEY) === "1" ? "off" : "auto";
	} catch {
		return "auto";
	}
}

export function setSplashPreference(pref: SplashPreference): void {
	try {
		localStorage.setItem(SPLASH_PREF_KEY, pref);
		localStorage.removeItem(SPLASH_DISABLED_KEY);
	} catch {
		// 存储不可用时静默降级
	}
}

/** 旧界面设置页的开关：关 = off，开 = 回到 auto（已选完整 / 极速则保持） */
export function isSplashEnabled(): boolean {
	return getSplashPreference() !== "off";
}

export function setSplashEnabled(enabled: boolean): void {
	if (!enabled) setSplashPreference("off");
	else if (getSplashPreference() === "off") setSplashPreference("auto");
}

/** 开着且本次运行还没播过才播放 */
export function shouldPlaySplash(): boolean {
	if (!isSplashEnabled()) return false;
	try {
		return sessionStorage.getItem(PLAYED_KEY) !== "1";
	} catch {
		return true;
	}
}

/** 指定了完整 / 极速就照办；auto：这个版本完整播放过就走极速，否则（首次安装 / 版本更新）完整播放 */
export function splashMode(version: string): SplashMode {
	const pref = getSplashPreference();
	if (pref === "full" || pref === "fast") return pref;
	try {
		return localStorage.getItem(SPLASH_SEEN_VERSION_KEY) === version ? "fast" : "full";
	} catch {
		return "fast";
	}
}

/** 播完（含跳过）后记下：本次运行不再播，本版本以后走极速模式 */
export function markSplashPlayed(version: string): void {
	try {
		sessionStorage.setItem(PLAYED_KEY, "1");
		localStorage.setItem(SPLASH_SEEN_VERSION_KEY, version);
	} catch {
		// 存储不可用时静默降级：下次启动按首次处理
	}
}

const splashRuntime = { active: false };
const splashListeners = new Set<() => void>();

/** 开屏动画当前是否正在播放（未挂载 SplashHost 时默认为 false，不影响独立单测） */
export function isSplashActive(): boolean {
	return splashRuntime.active;
}

/** 由 SplashHost 同步更新开屏动画活跃状态 */
export function setSplashActive(active: boolean): void {
	if (splashRuntime.active === active) return;
	splashRuntime.active = active;
	for (const listener of splashListeners) listener();
}

/** 订阅开屏动画活跃状态变化（兼容 React useSyncExternalStore） */
export function subscribeSplashActive(listener: () => void): () => void {
	splashListeners.add(listener);
	return () => {
		splashListeners.delete(listener);
	};
}
