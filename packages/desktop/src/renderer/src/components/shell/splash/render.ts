import { drawHorizonProgress } from "./draw-horizon";
import { drawMilestones, type MilestoneLabel } from "./draw-milestones";
import { drawMeadow, drawSun } from "./draw-scenery";
import { drawSquadron, drawStreamlines } from "./draw-squadron";
import { clamp, type SplashFrame } from "./scene";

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
