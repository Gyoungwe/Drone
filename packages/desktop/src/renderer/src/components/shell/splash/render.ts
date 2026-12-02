import { drawHorizonProgress } from "./draw-horizon";
import { drawMilestones, type MilestoneLabel } from "./draw-milestones";
import { drawMeadow, drawSun } from "./draw-scenery";
import { drawSquadron, drawStreamlines } from "./draw-squadron";
import { clamp, type SplashFrame, traceHorizon } from "./scene";

/** 一帧的绘制顺序：太阳 → 草坪与剪影 → 地平线进度与流光 → 地标与引线注释 → 流线 → 编队 */
export function renderSplashFrame(
	frame: Omit<SplashFrame, "lead" | "now">,
	progress: number,
	nowMs: number,
	labels: readonly MilestoneLabel[],
): void {
	const f: SplashFrame = { ...frame, lead: clamp(progress, 0, 1), now: nowMs / 1000 };
	f.ctx.clearRect(0, 0, f.w, f.h);
	drawSun(f);
	drawMeadow(f);
	drawHorizonProgress(f);
	drawMilestones(f, labels);
	drawStreamlines(f);
	drawSquadron(f);
}

/**
 * 静止的草坪（首页等收尾处用）：与启动动画同一条地平线、同一片草叶与剪影，
 * 定格在播完的样子（全部点亮、无风摆）；地平线只描 1px 细线，不画流光、地标与编队。
 */
export function renderMeadowStill(frame: Omit<SplashFrame, "lead" | "now">): void {
	const f: SplashFrame = { ...frame, lead: 1, now: 0 };
	f.ctx.clearRect(0, 0, f.w, f.h);
	f.ctx.save();
	f.ctx.strokeStyle = f.c.borderStrong;
	f.ctx.lineWidth = 1;
	traceHorizon(f, 0, 1, 160);
	f.ctx.stroke();
	f.ctx.restore();
	drawMeadow(f);
}
