import { useRef } from "react";
import { drawHorizonProgress } from "../../components/shell/splash/draw-horizon";
import { drawMilestones, type MilestoneLabel } from "../../components/shell/splash/draw-milestones";
import { drawMeadow, drawSun } from "../../components/shell/splash/draw-scenery";
import { drawSquadron, drawStreamlines } from "../../components/shell/splash/draw-squadron";
import { clamp, type SplashFrame } from "../../components/shell/splash/scene";
import type { RunState } from "./process-model";
import { type SceneFrame, toneFor, useSceneCanvas } from "./scene-canvas";

/** 草坪画布逻辑尺寸下限：编队最高飞到地平线上方 ~94px，地标注释在其上 */
const MIN = { w: 360, h: 132 };
/** 每帧向目标进度靠近的比例：约 1 秒长到位，像开屏一样慢慢长出来 */
const GROWTH = 0.045;

/**
 * 下一帧显示的生长进度：运行中 / 等你定时缓缓追向本轮进度（等你定不再前进），
 * 新一轮开始时（目标明显回落）草坪重新生长；结束后长满。
 */
export function nextLead(shown: number, target: number, state: RunState): number {
	if (state === "done") return Math.min(1, shown + (1 - shown) * GROWTH * 2);
	if (state === "waiting") return shown;
	if (target < shown - 0.25) return target;
	return shown + (target - shown) * GROWTH;
}

/**
 * 下一帧的植物成熟度（尺寸由 0.5 倍到原尺寸，见 plantScale）：运行中从 0.35 随本轮生长到约 0.8，
 * 等你定 / 停止 / 出错时停住，完成后约 1 秒长到 1——开始时植物小，跑完变大。
 */
export function nextMaturity(current: number, lead: number, state: RunState): number {
	if (state === "done") return current >= 0.995 ? 1 : current + (1 - current) * 0.08;
	if (state === "running") return 0.35 + 0.45 * lead;
	return current;
}

/**
 * 会话草坪（输入框下方，与启动动画同一幅场景）：草叶、地标、流光与昆虫编队随会话状态生长——
 * 植物开始时小、跑完变大（nextMaturity）；运行中逐帧生长、编队伴飞；等你定时流光转琥珀并停住；完成后长满并定格；停止 / 出错流光转灰。
 * 四个地标的注释取本轮真实步骤（进行态 → 完成态），草坪讲的就是这一轮的故事。
 */
export function SessionMeadow({
	progress,
	state,
	labels,
	className = "",
}: {
	progress: number;
	state: RunState;
	labels: readonly MilestoneLabel[];
	className?: string;
}) {
	const live = state === "running" || state === "waiting";
	const shownRef = useRef(state === "done" ? 1 : progress);
	// 打开已完成的历史会话直接长满；本页内看着跑完的那一轮才播「变大」
	const maturityRef = useRef(state === "done" ? 1 : 0.35);
	const draw = (frame: SceneFrame, nowMs: number) => {
		shownRef.current = live ? nextLead(shownRef.current, progress, state) : state === "done" ? 1 : progress;
		maturityRef.current = nextMaturity(maturityRef.current, shownRef.current, state);
		const f: SplashFrame = {
			...frame,
			c: toneFor(frame.c, state),
			lead: clamp(shownRef.current, 0, 1),
			now: live ? nowMs / 1000 : 0,
			maturity: maturityRef.current,
		};
		f.ctx.clearRect(0, 0, f.w, f.h);
		drawSun(f);
		drawMeadow(f);
		drawHorizonProgress(f);
		drawMilestones(f, labels);
		if (state === "running") {
			drawStreamlines(f);
			drawSquadron(f);
		}
		// 运行中一直动；完成后长到 1 就停
		return live || maturityRef.current < 1;
	};
	const { stageRef, canvasRef } = useSceneCanvas(draw, live || state === "done", MIN);
	return (
		<div
			ref={stageRef}
			className={`v2-session-meadow ${className}`}
			aria-hidden="true"
			data-testid="v2-session-meadow"
			data-state={state}
		>
			<canvas ref={canvasRef} className="block h-full w-full" />
		</div>
	);
}
