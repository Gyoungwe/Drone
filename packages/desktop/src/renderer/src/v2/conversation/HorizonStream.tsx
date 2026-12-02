import { drawHorizonProgress } from "../../components/shell/splash/draw-horizon";
import { clamp, horizonPoint, type SplashFrame } from "../../components/shell/splash/scene";
import type { RunState } from "./process-model";
import { type SceneFrame, toneFor, useSceneCanvas } from "./scene-canvas";

/** 地平线振幅下限 11px：画布至少 44px 高才不裁到波谷 */
const MIN = { w: 200, h: 44 };

export interface StreamTick {
	at: number;
	done: boolean;
	warn: boolean;
}

/** 步骤刻度：已完成翠绿、等你定琥珀、未到细边空心 */
function drawTicks(f: SplashFrame, ticks: readonly StreamTick[], warn: string): void {
	const { ctx, c } = f;
	ctx.save();
	ctx.lineWidth = 1.4;
	for (const tick of ticks) {
		const p = horizonPoint(f, clamp(tick.at, 0.015, 0.985));
		ctx.fillStyle = tick.warn ? warn : tick.done ? c.ok : c.surface;
		ctx.strokeStyle = tick.warn ? warn : tick.done ? c.ok : c.borderStrong;
		ctx.beginPath();
		ctx.arc(p.x, p.y, tick.done || tick.warn ? 2.8 : 2.1, 0, Math.PI * 2);
		ctx.fill();
		ctx.stroke();
	}
	ctx.restore();
}

/**
 * 行内流光地平线（视觉规范的 HorizonProgressLine）：与启动动画同一条双谐波地平线与多层流光
 * （drawHorizonProgress），按运行状态换色，叠加步骤刻度点；运行 / 等你定时逐帧流动。
 */
export function HorizonStream({
	progress,
	state,
	ticks,
	className = "",
}: {
	progress: number;
	state: RunState;
	ticks: readonly StreamTick[];
	className?: string;
}) {
	const live = state === "running" || state === "waiting";
	const draw = (frame: SceneFrame, nowMs: number) => {
		const c = toneFor(frame.c, state);
		const f: SplashFrame = { ...frame, c, lead: clamp(progress, 0, 1), now: nowMs / 1000 };
		f.ctx.clearRect(0, 0, f.w, f.h);
		drawHorizonProgress(f);
		drawTicks(f, ticks, c.streamHead);
	};
	const { stageRef, canvasRef } = useSceneCanvas(draw, live, MIN);
	return (
		<div
			ref={stageRef}
			className={`v2-stream ${className}`}
			aria-hidden="true"
			data-testid="v2-horizon-stream"
		>
			<canvas ref={canvasRef} className="block h-full w-full" />
		</div>
	);
}
