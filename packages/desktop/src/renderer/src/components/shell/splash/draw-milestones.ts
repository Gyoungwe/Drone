import {
	clamp,
	easeOutBack,
	horizonMetrics,
	horizonPoint,
	horizonTangent,
	MILESTONES,
	type MilestoneKind,
	PAPPUS_SEEDS,
	plantScale,
	type SplashFrame,
} from "./scene";

/** 地标文案：经过前为进行态，经过后为完成态（按 MILESTONES 顺序） */
export interface MilestoneLabel {
	pending: string;
	done: string;
	/** 这一步失败了：到达后不打完成绿点、文字减淡（会话草坪用） */
	failed?: boolean;
}

interface Growth {
	passed: boolean;
	growth: number;
}

/** 拔高到 1 + growth·k 倍，并按 scale^-0.65 补偿线宽保持线描质感；返回补偿后的线宽 */
function grow(ctx: CanvasRenderingContext2D, growth: number, k: number, base = 1.25): number {
	const scale = 1 + growth * k;
	ctx.scale(scale, scale);
	return base / scale ** 0.65;
}

function stem(ctx: CanvasRenderingContext2D, cx: number, cy: number, tipX: number, tipY: number): void {
	ctx.beginPath();
	ctx.moveTo(0, 0);
	ctx.quadraticCurveTo(cx, cy, tipX, tipY);
	ctx.stroke();
}

function drawDandelion(f: SplashFrame, { passed, growth }: Growth): void {
	const { ctx, c } = f;
	const lw = grow(ctx, growth, 1.45);
	ctx.strokeStyle = passed ? c.ok : c.inkDim;
	ctx.lineWidth = lw;
	stem(ctx, -1.8, -10, 0, -20);
	if (growth > 0.1) {
		ctx.fillStyle = passed ? c.surface : "transparent";
		ctx.strokeStyle = c.ok;
		ctx.lineWidth = lw * 0.9;
		ctx.beginPath();
		ctx.moveTo(0, -1);
		ctx.quadraticCurveTo(-5 * growth, -4 * growth, -6.5 * growth, -1.5 * growth);
		ctx.quadraticCurveTo(-3 * growth, 0, 0, -1);
		ctx.moveTo(0, -1);
		ctx.quadraticCurveTo(5 * growth, -4.5 * growth, 6.5 * growth, -2 * growth);
		ctx.quadraticCurveTo(3 * growth, 0, 0, -1);
		ctx.fill();
		ctx.stroke();
	}
	ctx.strokeStyle = passed ? c.ink : c.inkDim;
	ctx.lineWidth = lw * 0.85;
	const headR = 5.5 + growth * 2.4;
	for (let s = 0; s < 16; s++) {
		const a = (s / 16) * Math.PI * 2;
		ctx.beginPath();
		ctx.moveTo(0, -20);
		ctx.lineTo(Math.cos(a) * headR, -20 + Math.sin(a) * headR);
		ctx.stroke();
	}
	ctx.fillStyle = passed ? c.ink : c.inkFaint;
	ctx.beginPath();
	ctx.arc(0, -20, 1.5, 0, Math.PI * 2);
	ctx.fill();
}

/** 蒲公英经过后 6 颗冠毛种子向右上飘散（画在未旋转的画布坐标里） */
function drawPappus(f: SplashFrame, t: number): void {
	const { ctx, c } = f;
	const base = horizonPoint(f, t);
	const driftT = clamp((f.lead - t) / 0.35, 0, 1);
	ctx.save();
	ctx.strokeStyle = c.inkDim;
	ctx.lineWidth = 0.95;
	PAPPUS_SEEDS.forEach((seed, s) => {
		const u = clamp((driftT - seed.delay) / 0.65, 0, 1);
		if (u <= 0) return;
		const sx = base.x + seed.vx * u + Math.sin(f.now * 3 + s) * 2.5;
		const sy = base.y - 46 + seed.vy * u;
		ctx.globalAlpha = (1 - u * 0.65) * 0.85;
		ctx.beginPath();
		ctx.moveTo(sx, sy);
		ctx.lineTo(sx - 2, sy + 4.5);
		ctx.moveTo(sx - 2.8, sy - 1.6);
		ctx.lineTo(sx, sy);
		ctx.lineTo(sx + 2.8, sy - 1.6);
		ctx.stroke();
	});
	ctx.restore();
}

function drawWildflower(f: SplashFrame, { passed, growth }: Growth): void {
	const { ctx, c } = f;
	const lw = grow(ctx, growth, 1.5);
	ctx.strokeStyle = passed ? c.ok : c.inkDim;
	ctx.lineWidth = lw;
	stem(ctx, 2.2, -10, 0, -19);
	if (growth > 0.1) {
		ctx.fillStyle = c.surface;
		ctx.strokeStyle = c.ok;
		ctx.beginPath();
		ctx.ellipse(-3 * growth, -8, 2.8 * growth, 1.3 * growth, -0.5, 0, Math.PI * 2);
		ctx.fill();
		ctx.stroke();
		ctx.beginPath();
		ctx.ellipse(3.2 * growth, -11, 2.6 * growth, 1.2 * growth, 0.5, 0, Math.PI * 2);
		ctx.fill();
		ctx.stroke();
	}
	const openR = 3.2 + growth * 2.6;
	ctx.fillStyle = c.surface;
	ctx.strokeStyle = passed ? c.ink : c.inkDim;
	ctx.lineWidth = lw;
	for (let p = 0; p < 6; p++) {
		const a = (p / 6) * Math.PI * 2 - Math.PI / 2;
		ctx.beginPath();
		ctx.ellipse(Math.cos(a) * openR, -19 + Math.sin(a) * openR, 2.7, 1.7, a, 0, Math.PI * 2);
		ctx.fill();
		ctx.stroke();
	}
	ctx.fillStyle = passed ? c.accent : c.inkFaint;
	ctx.beginPath();
	ctx.arc(0, -19, 1.9, 0, Math.PI * 2);
	ctx.fill();
	if (passed) sparkle(f, c.accent, 4.5, -22.5, 7);
}

/** 完成态的细线星芒（十字），按频率闪烁 */
function sparkle(f: SplashFrame, color: string, x: number, y: number, freq: number, base = 0.5): void {
	const { ctx } = f;
	ctx.strokeStyle = color;
	ctx.globalAlpha = base + (1 - base) * Math.sin(f.now * freq);
	ctx.beginPath();
	ctx.moveTo(x, y - 2);
	ctx.lineTo(x, y + 2);
	ctx.moveTo(x - 2, y);
	ctx.lineTo(x + 2, y);
	ctx.stroke();
}

const TWIG_LEAVES = [
	{ x: -1, y: -7, ang: -0.82, rx: 2.0, ry: 3.6 },
	{ x: 0.4, y: -11, ang: 0.78, rx: 2.1, ry: 3.9 },
	{ x: -0.4, y: -15, ang: -0.72, rx: 2.0, ry: 3.8 },
	{ x: 0.8, y: -18, ang: 0.62, rx: 1.9, ry: 3.5 },
	{ x: 1.2, y: -21, ang: -0.25, rx: 1.8, ry: 3.6 },
] as const;

function drawTwig(f: SplashFrame, { passed, growth }: Growth): void {
	const { ctx, c } = f;
	ctx.strokeStyle = passed ? c.ink : c.inkDim;
	ctx.lineWidth = grow(ctx, growth, 1.5);
	stem(ctx, -2.2, -11, 1.2, -22);
	const spread = 0.35 + growth * 0.7;
	ctx.fillStyle = passed ? c.ok : c.surface;
	ctx.strokeStyle = passed ? c.ok : c.inkDim;
	for (const leaf of TWIG_LEAVES) {
		ctx.save();
		ctx.translate(leaf.x, leaf.y);
		ctx.rotate(leaf.ang * spread);
		ctx.beginPath();
		ctx.ellipse(0, -leaf.ry * 0.85, leaf.rx, leaf.ry, 0, 0, Math.PI * 2);
		ctx.fill();
		ctx.stroke();
		ctx.restore();
	}
}

function drawWheat(f: SplashFrame, { passed, growth }: Growth): void {
	const { ctx, c } = f;
	if (passed) ctx.rotate(Math.sin(f.now * 2.8) * 0.055);
	ctx.strokeStyle = passed ? c.ink : c.inkDim;
	ctx.lineWidth = grow(ctx, growth, 1.55, 1.2);
	stem(ctx, 2.2, -12, 0, -23);
	ctx.fillStyle = passed ? c.sunCore : c.surface;
	for (let g = 0; g < 5; g++) {
		const gy = -8 - g * 3;
		ctx.beginPath();
		ctx.ellipse(-2.3, gy, 1.55, 2.5, -0.45, 0, Math.PI * 2);
		ctx.fill();
		ctx.stroke();
		ctx.beginPath();
		ctx.ellipse(2.3, gy - 1, 1.55, 2.5, 0.45, 0, Math.PI * 2);
		ctx.fill();
		ctx.stroke();
		if (!passed || g < 2) continue;
		ctx.beginPath();
		ctx.moveTo(-3.4, gy - 1.5);
		ctx.lineTo(-5.2, gy - 5);
		ctx.moveTo(3.4, gy - 2.5);
		ctx.lineTo(5.2, gy - 6);
		ctx.stroke();
	}
	if (passed) sparkle(f, c.ok, 0, -27, 6.5, 0.45);
}

const LANDMARKS: Record<MilestoneKind, (f: SplashFrame, g: Growth) => void> = {
	dandelion: drawDandelion,
	wildflower: drawWildflower,
	twig: drawTwig,
	wheat: drawWheat,
};

/** 地平线刻度点 + 1px 垂直引线（未到虚线、经过转实线）+ 下方同一基线的文案（完成态左侧点亮翠绿圆点） */
function drawLeaderLabel(f: SplashFrame, t: number, passed: boolean, label: MilestoneLabel): void {
	const { ctx, c } = f;
	const pt = horizonPoint(f, t);
	const labelY = Math.min(f.h - 18, horizonMetrics(f.w, f.h).baseY + 46);
	ctx.save();
	ctx.fillStyle = passed ? c.streamHead : c.surface;
	ctx.strokeStyle = passed ? c.ok : c.borderStrong;
	ctx.lineWidth = 1.5;
	ctx.beginPath();
	ctx.arc(pt.x, pt.y, passed ? 3.4 : 2.4, 0, Math.PI * 2);
	ctx.fill();
	ctx.stroke();
	ctx.strokeStyle = passed ? c.borderStrong : c.border;
	ctx.lineWidth = 1;
	if (!passed) ctx.setLineDash([2, 3]);
	ctx.beginPath();
	ctx.moveTo(pt.x, pt.y + 4.5);
	ctx.lineTo(pt.x, labelY - 12);
	ctx.stroke();
	ctx.setLineDash([]);
	const text = passed ? label.done : label.pending;
	ctx.font = `${passed ? "500" : "400"} ${f.w < 640 ? 10.5 : 11.5}px -apple-system, "PingFang SC", "Hiragino Sans GB", "Inter Variable", sans-serif`;
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	const ok = passed && !label.failed;
	if (ok) {
		ctx.fillStyle = c.ok;
		ctx.beginPath();
		ctx.arc(pt.x - ctx.measureText(text).width / 2 - 7, labelY, 2.5, 0, Math.PI * 2);
		ctx.fill();
	}
	ctx.fillStyle = ok ? c.ink : c.inkDim;
	ctx.fillText(text, pt.x + (ok ? 3 : 0), labelY);
	ctx.restore();
}

/** 四个地标：编队经过瞬间以 easeOutBack 弹性拔高，并切换完成态文案 */
export function drawMilestones(f: SplashFrame, labels: readonly MilestoneLabel[]): void {
	MILESTONES.forEach((m, i) => {
		const passed = f.lead >= m.t;
		const growth = passed ? easeOutBack(clamp((f.lead - m.t) / 0.1, 0, 1)) : 0;
		const pt = horizonPoint(f, m.t);
		f.ctx.save();
		f.ctx.translate(pt.x, pt.y);
		f.ctx.rotate(horizonTangent(f, m.t) * 0.45);
		f.ctx.scale(plantScale(f), plantScale(f));
		LANDMARKS[m.kind](f, { passed, growth });
		f.ctx.restore();
		if (m.kind === "dandelion" && passed) drawPappus(f, m.t);
		const label = labels[i];
		if (label) drawLeaderLabel(f, m.t, passed, label);
	});
}
