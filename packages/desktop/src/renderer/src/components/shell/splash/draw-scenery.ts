import {
	GRASS_BLADES,
	horizonPoint,
	horizonTangent,
	LAWN_PROPS,
	type LawnPropKind,
	plantScale,
	type SplashFrame,
	type SplashPalette,
	traceHorizon,
} from "./scene";

/** 天文太阳：右上方随进度缓缓微升，同心细环 + 缓慢旋转的 12 道光芒 */
export function drawSun(f: SplashFrame): void {
	const { ctx, c } = f;
	const coreR = 13;
	ctx.save();
	ctx.translate(f.w * 0.86, f.h * 0.22 - f.lead * 8);
	const glowR = 44 + f.lead * 10;
	const glow = ctx.createRadialGradient(0, 0, coreR * 0.4, 0, 0, glowR);
	glow.addColorStop(0, c.sunGlow);
	glow.addColorStop(1, "rgba(0,0,0,0)");
	ctx.fillStyle = glow;
	ctx.beginPath();
	ctx.arc(0, 0, glowR, 0, Math.PI * 2);
	ctx.fill();
	ctx.strokeStyle = c.borderStrong;
	ctx.lineWidth = 1;
	ctx.beginPath();
	ctx.arc(0, 0, coreR + 8, 0, Math.PI * 2);
	ctx.stroke();
	ctx.save();
	ctx.rotate(f.now * 0.14);
	ctx.strokeStyle = c.sunCore;
	ctx.globalAlpha = 0.55 + f.lead * 0.35;
	ctx.lineWidth = 1.1;
	for (let i = 0; i < 12; i++) {
		const a = (i / 12) * Math.PI * 2;
		const outer = coreR + (i % 2 === 0 ? 15 : 11);
		ctx.beginPath();
		ctx.moveTo(Math.cos(a) * (coreR + 4), Math.sin(a) * (coreR + 4));
		ctx.lineTo(Math.cos(a) * outer, Math.sin(a) * outer);
		ctx.stroke();
	}
	ctx.restore();
	ctx.fillStyle = c.surface;
	ctx.strokeStyle = c.sunCore;
	ctx.lineWidth = 1.4;
	ctx.beginPath();
	ctx.arc(0, 0, coreR, 0, Math.PI * 2);
	ctx.fill();
	ctx.stroke();
	ctx.restore();
}

/** 远处虚线山脊 + 128 株草叶（领航经过附近 0.08 范围内拂风摆动） */
export function drawMeadow(f: SplashFrame): void {
	const { ctx, c } = f;
	ctx.save();
	ctx.strokeStyle = c.border;
	ctx.lineWidth = 1;
	ctx.setLineDash([3, 5]);
	traceHorizon(f, 0, 1, 110, (t) => -12 - Math.sin(t * Math.PI * 2.4 + 0.6) * 6);
	ctx.stroke();
	ctx.restore();

	const size = plantScale(f);
	ctx.save();
	ctx.lineCap = "round";
	GRASS_BLADES.forEach((g, i) => {
		const pt = horizonPoint(f, g.t);
		const passed = g.t <= f.lead;
		const dist = Math.abs(g.t - f.lead);
		const breeze =
			dist < 0.08
				? Math.sin(f.now * 12 + i) * (1 - dist / 0.08) * 3.5
				: Math.sin(f.now * 1.8 + i * 0.4) * 0.7;
		ctx.save();
		ctx.translate(pt.x, pt.y);
		ctx.rotate(horizonTangent(f, g.t) * 0.6);
		ctx.strokeStyle = passed ? (g.emerald ? c.ok : c.ink) : c.inkFaint;
		ctx.globalAlpha = passed ? (g.emerald ? 0.85 : 0.68) : 0.4;
		ctx.lineWidth = passed ? 1.15 : 0.9;
		ctx.beginPath();
		ctx.moveTo(0, 0);
		ctx.quadraticCurveTo((g.lean + breeze) * 0.5, -g.height * 0.55 * size, g.lean + breeze, -g.height * size);
		ctx.stroke();
		ctx.restore();
	});
	ctx.restore();
	LAWN_PROPS.forEach((prop, i) => {
		const pt = horizonPoint(f, prop.t);
		ctx.save();
		ctx.translate(pt.x, pt.y);
		ctx.scale(prop.scale * size, prop.scale * size);
		PROP_DRAWERS[prop.kind](ctx, c, prop.t <= f.lead, f.now, i);
		ctx.restore();
	});
}

type PropDrawer = (
	ctx: CanvasRenderingContext2D,
	c: SplashPalette,
	passed: boolean,
	now: number,
	index: number,
) => void;

const drawTreeCanopy: PropDrawer = (ctx, c, passed, now, i) => {
	ctx.rotate(Math.sin(now * 1.6 + i) * (passed ? 0.025 : 0.01));
	ctx.strokeStyle = passed ? c.ink : c.inkDim;
	ctx.lineWidth = 1.2;
	ctx.beginPath();
	ctx.moveTo(0, 0);
	ctx.lineTo(0, -18);
	ctx.moveTo(0, -11);
	ctx.lineTo(-4.5, -16);
	ctx.moveTo(0, -13);
	ctx.lineTo(4.5, -17.5);
	ctx.stroke();
	ctx.fillStyle = passed ? c.surface : c.canvas;
	ctx.strokeStyle = passed ? c.ok : c.inkFaint;
	ctx.beginPath();
	ctx.arc(-5.5, -19, 6, 0, Math.PI * 2);
	ctx.arc(5.5, -19.5, 5.5, 0, Math.PI * 2);
	ctx.arc(0, -24.5, 7.2, 0, Math.PI * 2);
	ctx.fill();
	ctx.stroke();
	if (!passed) return;
	ctx.strokeStyle = c.ok;
	ctx.globalAlpha = 0.45;
	ctx.beginPath();
	ctx.arc(0, -24.5, 3.6, Math.PI * 1.15, Math.PI * 1.85);
	ctx.stroke();
};

const drawTreePine: PropDrawer = (ctx, c, passed, now, i) => {
	ctx.rotate(Math.sin(now * 1.5 + i * 2) * (passed ? 0.02 : 0.008));
	ctx.strokeStyle = passed ? c.ink : c.inkDim;
	ctx.lineWidth = 1.15;
	ctx.beginPath();
	ctx.moveTo(0, 0);
	ctx.lineTo(0, -26);
	ctx.stroke();
	ctx.fillStyle = passed ? c.surface : c.canvas;
	ctx.strokeStyle = passed ? c.ok : c.inkFaint;
	for (const tier of [
		{ y: -8, w: 8.5, h: 9 },
		{ y: -14, w: 6.8, h: 8.5 },
		{ y: -20, w: 5.0, h: 8 },
	]) {
		ctx.beginPath();
		ctx.moveTo(0, tier.y - tier.h);
		ctx.lineTo(-tier.w, tier.y);
		ctx.lineTo(tier.w, tier.y);
		ctx.closePath();
		ctx.fill();
		ctx.stroke();
	}
};

function polygon(ctx: CanvasRenderingContext2D, points: readonly (readonly [number, number])[]): void {
	ctx.beginPath();
	points.forEach(([x, y], i) => {
		if (i === 0) ctx.moveTo(x, y);
		else ctx.lineTo(x, y);
	});
	ctx.closePath();
	ctx.fill();
	ctx.stroke();
}

const drawBoulder: PropDrawer = (ctx, c, passed) => {
	ctx.fillStyle = c.surface;
	ctx.strokeStyle = passed ? c.ink : c.inkDim;
	ctx.lineWidth = 1.15;
	polygon(ctx, [
		[-10, 0],
		[-8, -6.5],
		[-2.5, -10],
		[4.5, -8],
		[8.5, -2.5],
		[10, 0],
	]);
	ctx.strokeStyle = passed ? c.borderStrong : c.border;
	ctx.lineWidth = 0.9;
	ctx.beginPath();
	ctx.moveTo(-2.5, -10);
	ctx.lineTo(-0.5, -4);
	ctx.lineTo(4.5, -8);
	ctx.moveTo(-0.5, -4);
	ctx.lineTo(-3, 0);
	ctx.stroke();
	ctx.strokeStyle = passed ? c.ink2 : c.inkFaint;
	ctx.lineWidth = 1;
	polygon(ctx, [
		[7.5, 0],
		[9.5, -4],
		[13.5, -3.5],
		[15.5, 0],
	]);
};

const drawClover: PropDrawer = (ctx, c, passed) => {
	ctx.strokeStyle = passed ? c.ok : c.inkFaint;
	ctx.lineWidth = 1.1;
	ctx.beginPath();
	ctx.moveTo(0, 0);
	ctx.lineTo(0, -6);
	ctx.stroke();
	for (const [ox, oy] of [
		[-2.2, -6.5],
		[2.2, -6.5],
		[0, -8.5],
	] as const) {
		ctx.beginPath();
		ctx.arc(ox, oy, 1.9, 0, Math.PI * 2);
		ctx.stroke();
	}
};

const drawMushroom: PropDrawer = (ctx, c, passed) => {
	ctx.strokeStyle = passed ? c.ink : c.inkFaint;
	ctx.fillStyle = passed ? c.surface : "transparent";
	ctx.lineWidth = 1.1;
	ctx.beginPath();
	ctx.moveTo(-1.5, 0);
	ctx.lineTo(-1.5, -4.5);
	ctx.moveTo(1.5, 0);
	ctx.lineTo(1.5, -4.5);
	ctx.stroke();
	ctx.beginPath();
	ctx.arc(0, -4.5, 4.5, Math.PI, 0);
	ctx.closePath();
	ctx.fill();
	ctx.stroke();
};

const PROP_DRAWERS: Record<LawnPropKind, PropDrawer> = {
	"tree-canopy": drawTreeCanopy,
	"tree-pine": drawTreePine,
	boulder: drawBoulder,
	clover: drawClover,
	mushroom: drawMushroom,
};
