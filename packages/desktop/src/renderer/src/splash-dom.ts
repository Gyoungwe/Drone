/**
 * 开屏 DOM 生成：index.html 中排在主 bundle 前的独立 module，首帧前同步建 DOM。
 * 图形取自 build/icon.svg（六边形准星 × 几何 D），坐标沿用 1024 网格，viewBox 只裁出标识区。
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

const MARK_SVG = `
<svg class="sp-mark" viewBox="160 160 704 704" width="88" height="88" aria-hidden="true">
	<path class="sp-hex" pathLength="1" d="M512 224 L761 368 L761 656 L512 800 L263 656 L263 368 Z" />
	<g class="sp-ticks">
		<line class="sp-tick sp-tick-n" x1="512" y1="176" x2="512" y2="200" />
		<line class="sp-tick sp-tick-s" x1="512" y1="824" x2="512" y2="848" />
		<line class="sp-tick sp-tick-w" x1="204" y1="512" x2="236" y2="512" />
		<line class="sp-tick sp-tick-e" x1="788" y1="512" x2="820" y2="512" />
	</g>
	<path class="sp-d" pathLength="1" d="M368 344 H482 C588 344 662 416 662 512 C662 608 588 680 482 680 H368 Z" />
	<circle class="sp-core" cx="484" cy="512" r="44" />
	<circle class="sp-orbit" cx="662" cy="364" r="22" />
</svg>`;

if (shouldSkipSplash()) {
	document.documentElement.dataset.appReady = "true";
} else {
	const splash = document.createElement("div");
	splash.id = "splash";
	splash.setAttribute("aria-hidden", "true");
	splash.innerHTML = `<div class="sp-stage">${MARK_SVG}<span class="sp-word">Drone</span></div>`;
	document.body.append(splash);
}
