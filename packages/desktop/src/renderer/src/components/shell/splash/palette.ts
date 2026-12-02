import type { SplashPalette } from "./scene";

/** 色板全部来自 CSS 语义 Token（globals.css + styles/drone-tokens.css），亮暗由 data-theme 决定。 */
export function resolveSplashPalette(root: HTMLElement = document.documentElement): SplashPalette {
	const styles = getComputedStyle(root);
	const token = (name: string) => styles.getPropertyValue(name).trim();
	return {
		canvas: token("--color-canvas"),
		surface: token("--color-surface"),
		ink: token("--color-ink"),
		ink2: token("--color-ink-2"),
		inkDim: token("--color-ink-dim"),
		inkFaint: token("--color-ink-faint"),
		border: token("--color-border"),
		borderStrong: token("--color-border-strong"),
		ok: token("--color-ok"),
		accent: token("--color-accent"),
		sunCore: token("--color-sun-stroke"),
		sunGlow: token("--color-sun-glow"),
		streamTail: token("--color-stream-tail"),
		streamMid: token("--color-stream-mid"),
		streamHead: token("--color-stream-head"),
		streamCore: token("--color-stream-core"),
		streamHalo: token("--color-stream-halo"),
	};
}
