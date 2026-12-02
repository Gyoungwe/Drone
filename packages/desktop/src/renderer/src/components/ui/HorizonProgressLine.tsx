import { useId } from "react";
import { horizonPoint } from "../shell/splash/scene";

/** 视口坐标（SVG 按宽度拉伸，描边不随拉伸变粗） */
const VIEW_W = 720;
const VIEW_H = 40;
const STEPS = 96;

/**
 * 地平线路径（与启动动画同一条曲线 horizonPoint，不复制算法）：
 * rolling = 起伏草坪线；flat = 同一基线上的水平线。
 */
export function horizonPath(variant: "rolling" | "flat", steps = STEPS): string {
	const frame = { w: VIEW_W, h: VIEW_H };
	const points = Array.from({ length: steps + 1 }, (_, i) => {
		const p = horizonPoint(frame, i / steps);
		const y = variant === "flat" ? horizonPoint(frame, 0).y : p.y;
		return `${i === 0 ? "M" : "L"}${p.x.toFixed(1)} ${y.toFixed(1)}`;
	});
	return points.join(" ");
}

/**
 * 地平线细线（docs/design/visual-language.md「共享原语」）。目前只做静态收尾线：
 * 1px、语义细线色、两端渐隐；进度流光（progress / indeterminate）待长任务进度界面落地时再加。
 */
export function HorizonProgressLine({
	variant = "rolling",
	className = "",
}: {
	variant?: "rolling" | "flat";
	className?: string;
}) {
	const fadeId = `horizon-fade-${useId().replace(/[^\w-]/g, "")}`;
	return (
		<svg
			className={`block h-10 w-full text-border-strong ${className}`}
			viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
			preserveAspectRatio="none"
			aria-hidden="true"
			data-testid="horizon-line"
		>
			<defs>
				<linearGradient id={fadeId} x1="0" x2="1" y1="0" y2="0">
					<stop offset="0" stopColor="currentColor" stopOpacity="0" />
					<stop offset="0.2" stopColor="currentColor" stopOpacity="1" />
					<stop offset="0.8" stopColor="currentColor" stopOpacity="1" />
					<stop offset="1" stopColor="currentColor" stopOpacity="0" />
				</linearGradient>
			</defs>
			<path
				d={horizonPath(variant)}
				fill="none"
				stroke={`url(#${fadeId})`}
				strokeWidth={1}
				vectorEffect="non-scaling-stroke"
			/>
		</svg>
	);
}
