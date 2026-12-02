import { horizonPoint, type SplashFrame, traceHorizon } from "./scene";

/** 三层流光（10px 柔光晕 + 4.2px 主流光 + 1.6px 高光芯），与地平线完全重合 */
function drawStream(f: SplashFrame): void {
	const { ctx, c, lead } = f;
	const trailStart = Math.max(0, lead - 0.24);
	const p0 = horizonPoint(f, trailStart);
	const p1 = horizonPoint(f, lead);
	const grad = ctx.createLinearGradient(p0.x, p0.y, p1.x, p1.y);
	grad.addColorStop(0, c.streamTail);
	grad.addColorStop(0.45, c.streamMid);
	grad.addColorStop(0.85, c.streamHead);
	grad.addColorStop(1, c.streamCore);
	ctx.strokeStyle = grad;
	ctx.lineWidth = 10;
	ctx.globalAlpha = 0.28 + 0.08 * Math.sin(f.now * 6);
	traceHorizon(f, trailStart, lead, 32);
	ctx.stroke();
	ctx.lineWidth = 4.2;
	ctx.globalAlpha = 0.88;
	ctx.stroke();
	ctx.strokeStyle = c.streamCore;
	ctx.lineWidth = 1.6;
	ctx.globalAlpha = 0.95;
	traceHorizon(f, Math.max(0, lead - 0.09), lead, 16);
	ctx.stroke();
}

/** 前端光晕、脉冲光珠与 8 颗上升微粒 */
function drawLeadBead(f: SplashFrame): void {
	const { ctx, c, lead } = f;
	const p1 = horizonPoint(f, lead);
	ctx.globalAlpha = 1;
	const haloR = 18 + Math.sin(f.now * 8) * 2.5;
	const glow = ctx.createRadialGradient(p1.x, p1.y, 1, p1.x, p1.y, haloR);
	glow.addColorStop(0, c.streamHead);
	glow.addColorStop(0.35, c.streamHalo);
	glow.addColorStop(1, "rgba(0,0,0,0)");
	ctx.fillStyle = glow;
	ctx.beginPath();
	ctx.arc(p1.x, p1.y, haloR, 0, Math.PI * 2);
	ctx.fill();
	ctx.fillStyle = c.streamCore;
	ctx.strokeStyle = c.streamHead;
	ctx.lineWidth = 2;
	ctx.beginPath();
	ctx.arc(p1.x, p1.y, 3.8, 0, Math.PI * 2);
	ctx.fill();
	ctx.stroke();
	for (let s = 0; s < 8; s++) {
		const st = lead - 0.015 - s * 0.025;
		if (st < 0) continue;
		const sp = horizonPoint(f, st, -Math.abs(Math.sin(f.now * 5 + s * 1.4)) * 9 - 2);
		ctx.fillStyle = s % 2 === 0 ? c.streamHead : c.streamMid;
		ctx.globalAlpha = (0.35 + 0.65 * Math.abs(Math.sin(f.now * 9 + s * 1.9))) * (1 - s * 0.11);
		ctx.beginPath();
		ctx.arc(sp.x, sp.y, s < 3 ? 1.9 : 1.35, 0, Math.PI * 2);
		ctx.fill();
	}
}

/** 重合进度条：未经过段 1.6px 强边线，经过段 2.2px 主墨 + 流光 */
export function drawHorizonProgress(f: SplashFrame): void {
	const { ctx, c, lead } = f;
	ctx.save();
	ctx.lineCap = "round";
	ctx.lineJoin = "round";
	ctx.strokeStyle = c.borderStrong;
	ctx.lineWidth = 1.6;
	traceHorizon(f, 0, 1, 110);
	ctx.stroke();
	if (lead > 0.002) {
		ctx.strokeStyle = c.ink;
		ctx.lineWidth = 2.2;
		traceHorizon(f, 0, lead, Math.max(2, Math.floor(110 * lead)));
		ctx.stroke();
		drawStream(f);
		drawLeadBead(f);
	}
	ctx.restore();
}
