// @vitest-environment jsdom
import { render } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useSceneCanvas } from "./scene-canvas";

vi.stubGlobal("React", React);
vi.mock("../../components/shell/splash/attach-canvas", () => ({
	attachCanvas: () => ({ frame: () => ({}), detach: () => undefined }),
}));

function Probe({ label, draw }: { label: string; draw: (label: string) => boolean }) {
	const { stageRef, canvasRef } = useSceneCanvas(() => draw(label), true, { w: 10, h: 10 });
	return (
		<div ref={stageRef}>
			<canvas ref={canvasRef} />
		</div>
	);
}

describe("useSceneCanvas", () => {
	afterEach(() => vi.restoreAllMocks());

	it("redraws on every update while animating, even when frames are throttled", () => {
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({} as never);
		// 窗口失焦 / 被遮挡时 rAF 不触发：画面仍须跟上状态
		vi.stubGlobal("requestAnimationFrame", () => 1);
		vi.stubGlobal("cancelAnimationFrame", () => undefined);
		const draw = vi.fn((_label: string) => true);
		const view = render(<Probe label="running" draw={draw} />);
		view.rerender(<Probe label="waiting" draw={draw} />);
		expect(draw).toHaveBeenLastCalledWith("waiting");
	});
});
