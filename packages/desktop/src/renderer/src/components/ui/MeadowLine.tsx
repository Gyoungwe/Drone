import { useEffect, useRef } from "react";
import { attachCanvas } from "../shell/splash/attach-canvas";
import { renderMeadowStill } from "../shell/splash/render";

/** 草坪条的逻辑尺寸下限：高度要容下乔木 / 松树剪影与远处虚线山脊 */
const MIN_SIZE = { w: 320, h: 88 };

/**
 * 静止草坪线（docs/design/visual-language.md「植物线描」）：与启动动画同一条地平线、
 * 同一片草叶与剪影（乔木、松、石块、三叶草、蘑菇），定格在播完的样子；
 * 颜色取语义 Token，随主题重画。用于首页输入框下的收尾，整体透明度由调用方的样式控制。
 */
export function MeadowLine({ className = "" }: { className?: string }) {
	const stageRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	useEffect(() => {
		const stage = stageRef.current;
		const canvas = canvasRef.current;
		const ctx = canvas?.getContext("2d");
		if (!stage || !canvas || !ctx) return;
		const view = attachCanvas(canvas, stage, ctx, () => renderMeadowStill(view.frame()), MIN_SIZE);
		renderMeadowStill(view.frame());
		return view.detach;
	}, []);
	return (
		<div
			ref={stageRef}
			className={`h-[88px] w-full ${className}`}
			aria-hidden="true"
			data-testid="meadow-line"
		>
			<canvas ref={canvasRef} className="block h-full w-full" />
		</div>
	);
}
