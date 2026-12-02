/**
 * 轻量开屏 DOM 生成：index.html 中排在主 bundle 前的独立 module，首帧前同步建 DOM。
 * 若用户关闭了开屏动画（localStorage.drone.splash.disabled === "1"）或本次运行已播过，
 * 零 DOM 注入并立即置 data-app-ready="true"，完全不拖慢启动。
 */

const DISABLED_KEY = "drone.splash.disabled";
const PLAYED_KEY = "pi-splash-played";

function shouldSkipSplash(): boolean {
	try {
		return localStorage.getItem(DISABLED_KEY) === "1" || sessionStorage.getItem(PLAYED_KEY) === "1";
	} catch {
		return false;
	}
}

if (shouldSkipSplash()) {
	document.documentElement.dataset.appReady = "true";
} else {
	const splash = document.createElement("div");
	splash.id = "splash";
	splash.setAttribute("aria-hidden", "true");
	splash.innerHTML = `
		<div class="sp-stage">
			<svg class="sp-mark" viewBox="0 0 128 128" width="60" height="60" aria-hidden="true">
				<path class="sp-hex" d="M64 12 L109 38 L109 90 L64 116 L19 90 L19 38 Z" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round" />
				<path class="sp-d" d="M40 36 H59 C77 36 90 48.5 90 64 C90 79.5 77 92 59 92 H40 Z" fill="none" stroke="currentColor" stroke-width="9.5" stroke-linejoin="round" stroke-linecap="round" />
				<circle class="sp-core" cx="59" cy="64" r="7.5" fill="currentColor" />
				<circle class="sp-orbit" cx="90" cy="39" r="3.6" fill="currentColor" />
			</svg>
			<span class="sp-word">Drone</span>
			<span class="sp-line" aria-hidden="true"></span>
		</div>`;
	document.body.append(splash);
}
