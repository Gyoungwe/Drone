/**
 * 启动动画画布的共享几何与常量（docs/design/splash.md §3）：
 * 双谐波地平线、切线角、地标 / 草坪 / 编队配置。纯函数，不读全局。
 */

export interface SplashPalette {
	canvas: string;
	surface: string;
	ink: string;
	ink2: string;
	inkDim: string;
	inkFaint: string;
	border: string;
	borderStrong: string;
	ok: string;
	accent: string;
	sunCore: string;
	sunGlow: string;
	streamTail: string;
	streamMid: string;
	streamHead: string;
	streamCore: string;
	streamHalo: string;
}

/** 一帧的绘制上下文：画布、逻辑尺寸、色板、领航进度与时间（秒） */
export interface SplashFrame {
	ctx: CanvasRenderingContext2D;
	w: number;
	h: number;
	c: SplashPalette;
	lead: number;
	now: number;
	/** 0..1 植物成熟度：草叶、草坪剪影与地标按 0.5 + 0.5·maturity 缩放（会话草坪随本轮由小长大）；缺省 = 1 */
	maturity?: number;
}

export type MilestoneKind = "dandelion" | "wildflower" | "twig" | "wheat";
export type LawnPropKind = "tree-canopy" | "tree-pine" | "boulder" | "clover" | "mushroom";
export type InsectId = "bee" | "dragonfly" | "beetle" | "mantis" | "ant";

export interface Flyer {
	dt: number;
	alt: number;
	amp: number;
	freq: number;
	phase: number;
}

export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** 植物尺寸倍率：成熟度 0 → 0.5 倍，1（缺省，启动动画与首页草坪）→ 原尺寸 */
export const plantScale = (f: Pick<SplashFrame, "maturity">): number =>
	0.5 + 0.5 * clamp(f.maturity ?? 1, 0, 1);

export const easeOutBack = (x: number): number => {
	const c1 = 1.70158;
	return 1 + (c1 + 1) * (x - 1) ** 3 + c1 * (x - 1) ** 2;
};

/** 四个科研闭环地标在地平线上的位置（文案由调用方按语言传入） */
export const MILESTONES: readonly { t: number; kind: MilestoneKind }[] = [
	{ t: 0.16, kind: "dandelion" },
	{ t: 0.4, kind: "wildflower" },
	{ t: 0.64, kind: "twig" },
	{ t: 0.86, kind: "wheat" },
];

export const LAWN_PROPS: readonly { t: number; kind: LawnPropKind; scale: number }[] = [
	{ t: 0.05, kind: "tree-canopy", scale: 1.05 },
	{ t: 0.1, kind: "boulder", scale: 0.95 },
	{ t: 0.25, kind: "boulder", scale: 1.15 },
	{ t: 0.29, kind: "tree-pine", scale: 0.92 },
	{ t: 0.49, kind: "boulder", scale: 1.0 },
	{ t: 0.52, kind: "clover", scale: 1.0 },
	{ t: 0.71, kind: "tree-canopy", scale: 0.96 },
	{ t: 0.75, kind: "boulder", scale: 0.85 },
	{ t: 0.92, kind: "tree-pine", scale: 1.08 },
	{ t: 0.96, kind: "mushroom", scale: 1.0 },
];

/** 128 株确定性草叶（0.01..0.99） */
export const GRASS_BLADES: readonly { t: number; height: number; lean: number; emerald: boolean }[] =
	Array.from({ length: 128 }, (_, i) => {
		const seed = Math.sin(i * 19.31 + 0.7) * 43758.5453;
		const r = seed - Math.floor(seed);
		return { t: 0.01 + (i / 127) * 0.98, height: 5 + r * 9.5, lean: (r - 0.5) * 6, emerald: i % 3 === 0 };
	});

/** 五位内置助手的错落纵队：蜜蜂领航，其余依次落后 */
export const SQUADRON: readonly (Flyer & { id: InsectId })[] = [
	{ id: "bee", dt: 0, alt: 56, amp: 3.2, freq: 4.2, phase: 0 },
	{ id: "dragonfly", dt: -0.042, alt: 82, amp: 2.6, freq: 3.6, phase: 1.1 },
	{ id: "beetle", dt: -0.076, alt: 44, amp: 2.4, freq: 3.1, phase: 2.2 },
	{ id: "mantis", dt: -0.114, alt: 72, amp: 2.9, freq: 3.5, phase: 3.3 },
	{ id: "ant", dt: -0.148, alt: 50, amp: 2.4, freq: 4.0, phase: 4.4 },
];

export const COMPANIONS: readonly Flyer[] = [
	{ dt: -0.022, alt: 94, amp: 2.2, freq: 4.8, phase: 0.5 },
	{ dt: -0.058, alt: 34, amp: 1.9, freq: 4.3, phase: 1.7 },
	{ dt: -0.096, alt: 88, amp: 2.4, freq: 4.0, phase: 2.9 },
	{ dt: -0.132, alt: 64, amp: 2.0, freq: 4.6, phase: 4.1 },
];

export const PAPPUS_SEEDS: readonly { vx: number; vy: number; delay: number }[] = [
	{ vx: 20, vy: -18, delay: 0 },
	{ vx: 34, vy: -28, delay: 0.04 },
	{ vx: 46, vy: -16, delay: 0.08 },
	{ vx: 28, vy: -36, delay: 0.12 },
	{ vx: 52, vy: -30, delay: 0.16 },
	{ vx: 38, vy: -42, delay: 0.2 },
];

export function horizonMetrics(w: number, h: number) {
	const padX = Math.max(44, w * 0.065);
	return {
		padX,
		spanW: Math.max(200, w - padX * 2),
		baseY: h * 0.7,
		amp: Math.min(18, Math.max(11, h * 0.055)),
	};
}

/** 地平线上 t∈[0,1] 处的点：y = base − A(0.68 sin(1.85πt − 0.35) + 0.32 sin(3.7πt + 0.9)) */
export function horizonPoint(f: Pick<SplashFrame, "w" | "h">, t: number, offsetY = 0) {
	const { padX, spanW, baseY, amp } = horizonMetrics(f.w, f.h);
	const hill =
		Math.sin(t * Math.PI * 1.85 - 0.35) * amp * 0.68 + Math.sin(t * Math.PI * 3.7 + 0.9) * amp * 0.32;
	return { x: padX + t * spanW, y: baseY - hill + offsetY };
}

export function horizonTangent(f: Pick<SplashFrame, "w" | "h">, t: number): number {
	const p1 = horizonPoint(f, clamp(t - 0.002, 0, 1));
	const p2 = horizonPoint(f, clamp(t + 0.002, 0, 1));
	return Math.atan2(p2.y - p1.y, p2.x - p1.x);
}

/** 沿地平线（可带逐点偏移）从 t0 到 t1 描一条折线路径（只建路径，不描边） */
export function traceHorizon(
	f: SplashFrame,
	t0: number,
	t1: number,
	steps: number,
	offset: (t: number) => number = () => 0,
): void {
	f.ctx.beginPath();
	for (let i = 0; i <= steps; i++) {
		const t = t0 + (i / steps) * (t1 - t0);
		const pt = horizonPoint(f, t, offset(t));
		if (i === 0) f.ctx.moveTo(pt.x, pt.y);
		else f.ctx.lineTo(pt.x, pt.y);
	}
}
