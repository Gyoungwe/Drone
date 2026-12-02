import { resolveSplashPalette } from "./palette";

/**
 * 把画布接到容器上（启动动画与首页草坪共用）：按容器尺寸与 DPR（上限 2）设定像素，
 * 容器变化或主题切换（data-theme / class）时重取色板并重画；min 为逻辑尺寸下限。
 */
export function attachCanvas(
	canvas: HTMLCanvasElement,
	stage: HTMLElement,
	ctx: CanvasRenderingContext2D,
	redraw: () => void,
	min: { w: number; h: number } = { w: 320, h: 240 },
) {
	const view = { w: 860, h: 290, c: resolveSplashPalette() };
	const resize = () => {
		const rect = stage.getBoundingClientRect();
		view.w = Math.max(min.w, rect.width || 860);
		view.h = Math.max(min.h, rect.height || 290);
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
