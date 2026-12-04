import { useEffect, useRef } from "react";
import { attachCanvas } from "../../components/shell/splash/attach-canvas";
import type { SplashFrame, SplashPalette } from "../../components/shell/splash/scene";
import type { RunState } from "./process-model";

export type SceneFrame = Omit<SplashFrame, "lead" | "now">;

/**
 * 会话页画布（流光地平线、会话草坪）共用：画布按容器 / 主题自动重画（attachCanvas），
 * animate 为真时逐帧重画（流光、草叶风摆、编队飞行），否则只画一帧；系统要求减少动态效果时不做逐帧动画。
 * draw 返回 false 表示画面已经稳定（如完成后的长大动画播完），逐帧循环随即停下。
 */
export function useSceneCanvas(
	draw: ((frame: SceneFrame, nowMs: number) => boolean) | ((frame: SceneFrame, nowMs: number) => void),
	animate: boolean,
	min: { w: number; h: number },
) {
	const stageRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const drawRef = useRef(draw);
	drawRef.current = draw;
	const viewRef = useRef<ReturnType<typeof attachCanvas> | null>(null);
	const minRef = useRef(min);

	useEffect(() => {
		const stage = stageRef.current;
		const canvas = canvasRef.current;
		const ctx = canvas?.getContext("2d");
		if (!stage || !canvas || !ctx) return;
		const view = attachCanvas(
			canvas,
			stage,
			ctx,
			() => drawRef.current(view.frame(), performance.now()),
			minRef.current,
		);
		viewRef.current = view;
		drawRef.current(view.frame(), performance.now());
		return () => {
			view.detach();
			viewRef.current = null;
		};
	}, []);

	// 逐帧循环：每次渲染后先补画一帧（进度、状态、注释变了立即可见——窗口失焦 / 被遮挡时 rAF 会被节流，
	// 不能只靠循环），再核对——该动而循环已停（比如完成后长大动画播完、随后又开始新一轮）就重新拉起；
	// 不该动就停掉。draw 返回 false 时循环自己停。
	const rafRef = useRef(0);
	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		drawRef.current(view.frame(), performance.now());
		const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
		if (!animate || reduced) {
			cancelAnimationFrame(rafRef.current);
			rafRef.current = 0;
			return;
		}
		if (rafRef.current) return;
		const loop = (now: number) => {
			rafRef.current = drawRef.current(view.frame(), now) === false ? 0 : requestAnimationFrame(loop);
		};
		rafRef.current = requestAnimationFrame(loop);
	});
	useEffect(() => () => cancelAnimationFrame(rafRef.current), []);

	return { stageRef, canvasRef };
}

/** 按运行状态给流光换色：等你定 → 警示色（琥珀），完成 → 翠绿收束；其余保持流光 Token */
export function toneFor(c: SplashPalette, state: RunState): SplashPalette {
	if (state === "waiting") {
		const warn =
			getComputedStyle(document.documentElement).getPropertyValue("--color-warn").trim() || c.streamHead;
		return { ...c, streamMid: warn, streamHead: warn, streamHalo: "transparent" };
	}
	if (state === "error" || state === "stopped")
		return { ...c, streamMid: c.inkFaint, streamHead: c.inkDim, streamHalo: "transparent" };
	return c;
}
