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
	draw: (frame: SceneFrame, nowMs: number) => boolean | void,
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

	useEffect(() => {
		const view = viewRef.current;
		if (!view) return;
		const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
		if (!animate || reduced) {
			drawRef.current(view.frame(), performance.now());
			return;
		}
		let raf = 0;
		const loop = (now: number) => {
			if (drawRef.current(view.frame(), now) !== false) raf = requestAnimationFrame(loop);
		};
		raf = requestAnimationFrame(loop);
		return () => cancelAnimationFrame(raf);
	}, [animate]);

	// 不逐帧时，输入（进度、状态）变化后补画一帧
	useEffect(() => {
		if (!animate && viewRef.current) drawRef.current(viewRef.current.frame(), performance.now());
	});

	return { stageRef, canvasRef };
}

/** 按运行状态给流光换色：等你定 → 警示色（琥珀），完成 → 翠绿收束；其余保持流光 Token */
export function toneFor(c: SplashPalette, state: RunState): SplashPalette {
	if (state === "waiting") {
		const warn =
			getComputedStyle(document.documentElement).getPropertyValue("--color-warn").trim() || c.streamHead;
		return { ...c, streamMid: warn, streamHead: warn, streamHalo: "transparent" };
	}
	if (state === "error" || state === "stopped") return { ...c, streamMid: c.inkFaint, streamHead: c.inkDim };
	return c;
}
