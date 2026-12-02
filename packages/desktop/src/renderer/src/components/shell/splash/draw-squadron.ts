import {
	COMPANIONS,
	clamp,
	horizonPoint,
	horizonTangent,
	type InsectId,
	type SplashFrame,
	SQUADRON,
} from "./scene";

/** 昆虫编队色板（docs/design/visual-language.md「Bot 编队」）：浅填充 / 深描边，眼点统一墨黑 */
export const INSECT_COLORS: Record<InsectId, { fill: string; stroke: string; wing: string }> = {
	bee: { fill: "#FDE68A", stroke: "#78350F", wing: "rgba(255,255,255,0.68)" },
	dragonfly: { fill: "#BAE6FD", stroke: "#0C4A6E", wing: "rgba(186,230,253,0.55)" },
	beetle: { fill: "#C7D2FE", stroke: "#312E81", wing: "rgba(199,210,254,0.5)" },
	mantis: { fill: "#A7F3D0", stroke: "#065F46", wing: "rgba(167,243,208,0.5)" },
	ant: { fill: "#FDBA74", stroke: "#7C2D12", wing: "rgba(254,215,170,0.55)" },
};
const EYE = "#0A0A0A";

type Ctx = CanvasRenderingContext2D;

function oval(ctx: Ctx, x: number, y: number, rx: number, ry: number, rot = 0): void {
	ctx.beginPath();
	ctx.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2);
	ctx.fill();
	ctx.stroke();
}

function dot(ctx: Ctx, x: number, y: number, r: number): void {
	ctx.fillStyle = EYE;
	ctx.beginPath();
	ctx.arc(x, y, r, 0, Math.PI * 2);
	ctx.fill();
}

/** 在 rotate(angle) 下画翅膀，用后复原 */
function wing(ctx: Ctx, fill: string, angle: number, draw: () => void): void {
	ctx.save();
	ctx.rotate(angle);
	ctx.fillStyle = fill;
	draw();
	ctx.restore();
}

function drawBee(ctx: Ctx, flap: number): void {
	const k = INSECT_COLORS.bee;
	ctx.strokeStyle = k.stroke;
	ctx.lineWidth = 1;
	wing(ctx, k.wing, -0.35 + flap * 0.7, () => oval(ctx, -2, -7, 5.5, 3, -0.3));
	ctx.fillStyle = k.fill;
	ctx.lineWidth = 1.4;
	oval(ctx, 0, 0, 8.5, 5.8);
	ctx.beginPath();
	ctx.moveTo(-3, -5.2);
	ctx.lineTo(-3, 5.2);
	ctx.moveTo(1.2, -5.5);
	ctx.lineTo(1.2, 5.5);
	ctx.stroke();
	dot(ctx, 5, -1.2, 1.1);
	ctx.beginPath();
	ctx.moveTo(7.5, -2.5);
	ctx.quadraticCurveTo(10.5, -5.5, 11.5, -4);
	ctx.stroke();
}

function drawDragonfly(ctx: Ctx, flap: number): void {
	const k = INSECT_COLORS.dragonfly;
	ctx.fillStyle = k.fill;
	ctx.strokeStyle = k.stroke;
	ctx.lineWidth = 1.25;
	oval(ctx, -2, 0, 10, 2.3);
	wing(ctx, k.wing, flap * 0.45, () => {
		oval(ctx, 1, -6.5, 2.5, 6.2, 0.25);
		oval(ctx, -2.5, -5.5, 2, 5, -0.2);
	});
	dot(ctx, 6.8, -0.6, 1);
}

function drawBeetle(ctx: Ctx, flap: number): void {
	const k = INSECT_COLORS.beetle;
	ctx.fillStyle = k.fill;
	ctx.strokeStyle = k.stroke;
	ctx.lineWidth = 1.35;
	oval(ctx, 0, 0, 7.5, 5.2);
	ctx.beginPath();
	ctx.moveTo(7, -1);
	ctx.quadraticCurveTo(11, -2, 12.5, -5.5);
	ctx.stroke();
	wing(ctx, k.wing, -0.2 + flap * 0.5, () => oval(ctx, -1, -5.5, 5, 2.3, -0.2));
	dot(ctx, 4.5, -1, 1);
}

function drawMantis(ctx: Ctx, flap: number): void {
	const k = INSECT_COLORS.mantis;
	ctx.fillStyle = k.fill;
	ctx.strokeStyle = k.stroke;
	ctx.lineWidth = 1.3;
	ctx.beginPath();
	ctx.moveTo(-8, 1);
	ctx.lineTo(1, -2.5);
	ctx.lineTo(7, -1);
	ctx.lineTo(1, 2.5);
	ctx.closePath();
	ctx.fill();
	ctx.stroke();
	ctx.beginPath();
	ctx.moveTo(5, 0.5);
	ctx.lineTo(8.5, 4);
	ctx.lineTo(10.5, 2);
	ctx.stroke();
	wing(ctx, k.wing, flap * 0.5, () => oval(ctx, -1.5, -5, 5.2, 2.2, -0.2));
	dot(ctx, 5.5, -1.2, 0.95);
}

function drawAnt(ctx: Ctx, flap: number): void {
	const k = INSECT_COLORS.ant;
	ctx.fillStyle = k.fill;
	ctx.strokeStyle = k.stroke;
	ctx.lineWidth = 1.25;
	oval(ctx, -4.5, 0.5, 3.6, 2.8);
	oval(ctx, 0.5, 0, 2.5, 2.1);
	ctx.fillStyle = "#FED7AA";
	oval(ctx, 5, -0.5, 2.6, 2.6);
	wing(ctx, k.wing, flap * 0.55, () => oval(ctx, -1, -4.2, 4.5, 1.8, -0.25));
	dot(ctx, 5.8, -1, 0.85);
}

const INSECTS: Record<InsectId, (ctx: Ctx, flap: number) => void> = {
	bee: drawBee,
	dragonfly: drawDragonfly,
	beetle: drawBeetle,
	mantis: drawMantis,
	ant: drawAnt,
};

/** 每位助手身后的渐变闪烁虚线流线（领航蜂用强调色） */
export function drawStreamlines(f: SplashFrame): void {
	const { ctx, c } = f;
	if (f.lead <= 0.01) return;
	ctx.save();
	ctx.lineCap = "round";
	ctx.setLineDash([6, 4]);
	ctx.lineDashOffset = -f.now * 38;
	SQUADRON.forEach((bot, i) => {
		const headT = f.lead + bot.dt;
		if (headT < 0.01 || headT > 1.06) return;
		const startT = Math.max(0, headT - (i === 0 ? 0.14 : 0.095));
		const endT = Math.min(1, headT - 0.012);
		if (endT <= startT) return;
		const pStart = horizonPoint(f, startT, -bot.alt);
		const pEnd = horizonPoint(f, endT, -bot.alt);
		const grad = ctx.createLinearGradient(pStart.x, pStart.y, pEnd.x, pEnd.y);
		grad.addColorStop(0, "rgba(0,0,0,0)");
		grad.addColorStop(1, i === 0 ? c.accent : c.inkDim);
		ctx.strokeStyle = grad;
		ctx.globalAlpha = 0.3 + 0.45 * Math.abs(Math.sin(f.now * 6.5 + bot.phase));
		ctx.lineWidth = i === 0 ? 1.35 : 0.95;
		ctx.beginPath();
		for (let s = 0; s <= 16; s++) {
			const u = startT + (s / 16) * (endT - startT);
			const bob = Math.sin(f.now * bot.freq + u * 18 + bot.phase) * bot.amp * 0.45;
			const pt = horizonPoint(f, u, -bot.alt + bob);
			if (s === 0) ctx.moveTo(pt.x, pt.y);
			else ctx.lineTo(pt.x, pt.y);
		}
		ctx.stroke();
	});
	ctx.restore();
}

function drawCompanions(f: SplashFrame): void {
	const { ctx, c } = f;
	ctx.save();
	ctx.strokeStyle = c.inkDim;
	ctx.lineWidth = 1;
	for (const comp of COMPANIONS) {
		const t = f.lead + comp.dt;
		if (t < 0 || t > 1.02) continue;
		const pt = horizonPoint(
			f,
			clamp(t, 0, 1),
			-comp.alt + Math.sin(f.now * comp.freq + comp.phase) * comp.amp,
		);
		const flap = Math.sin(f.now * 22 + comp.phase) * 2.5;
		ctx.save();
		ctx.translate(pt.x, pt.y);
		ctx.rotate(horizonTangent(f, clamp(t, 0, 1)));
		ctx.globalAlpha = 0.65;
		ctx.beginPath();
		ctx.moveTo(-3.5, 0);
		ctx.lineTo(3.5, 0);
		ctx.moveTo(0, 0);
		ctx.lineTo(-2, -3.5 + flap * 0.5);
		ctx.moveTo(0, 0);
		ctx.lineTo(2, -3.5 - flap * 0.5);
		ctx.stroke();
		ctx.restore();
	}
	ctx.restore();
}

/** 伴飞小虫 + 五位助手（从队尾画到领航，机头对齐地平线切线；进出画面时渐隐） */
export function drawSquadron(f: SplashFrame): void {
	drawCompanions(f);
	for (const bot of [...SQUADRON].reverse()) {
		const t = f.lead + bot.dt;
		if (t < -0.02 || t > 1.04) continue;
		const ct = clamp(t, 0, 1);
		const pt = horizonPoint(f, ct, -bot.alt + Math.sin(f.now * bot.freq + bot.phase) * bot.amp);
		const edge = t < 0.02 ? clamp((t + 0.02) / 0.04, 0, 1) : t > 0.98 ? clamp((1.04 - t) / 0.06, 0, 1) : 1;
		f.ctx.save();
		f.ctx.globalAlpha = edge;
		f.ctx.translate(pt.x, pt.y);
		f.ctx.rotate(horizonTangent(f, ct));
		INSECTS[bot.id](f.ctx, Math.sin(f.now * 26 + bot.phase) * 0.55);
		f.ctx.restore();
	}
}
