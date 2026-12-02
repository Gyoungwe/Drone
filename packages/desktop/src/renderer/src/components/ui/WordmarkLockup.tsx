/**
 * 品牌字标锁字（docs/design/visual-language.md「共享原语」）：
 * 等宽微标 + 语义状态点 / 紧字距 Drone 字标 / 左右 1px 对称细线锁定的副标题。
 * hero 用于启动动画；compact 供新任务首页、关于页复用。
 */
export type WordmarkStatus = "loading" | "done" | "idle";

const SIZE = {
	hero: { title: "text-[44px] leading-[48px]", rule: "w-11", gap: "mt-2" },
	compact: { title: "text-[26px] leading-[32px]", rule: "w-8", gap: "mt-1" },
} as const;

const DOT: Record<WordmarkStatus, string> = {
	loading: "bg-accent",
	done: "bg-ok",
	idle: "bg-ink-faint",
};

export function WordmarkLockup({
	size = "hero",
	eyebrow,
	title = "Drone",
	subtitle,
	status = "idle",
}: {
	size?: keyof typeof SIZE;
	eyebrow?: string;
	title?: string;
	subtitle?: string;
	status?: WordmarkStatus;
}) {
	const s = SIZE[size];
	return (
		<div className="flex flex-col items-center text-center" data-testid="wordmark-lockup">
			{eyebrow && (
				<div className="mb-1 inline-flex items-center gap-2 font-mono text-[11px] leading-4 tracking-[0.08em] text-ink-dim tabular-nums">
					<span
						className={`h-1.5 w-1.5 rounded-full transition-colors duration-200 ${DOT[status]}`}
						data-status={status}
						aria-hidden="true"
					/>
					<span>{eyebrow}</span>
				</div>
			)}
			<h1 className={`${s.title} font-semibold tracking-[-0.03em] text-ink`}>{title}</h1>
			{subtitle && (
				<div className={`${s.gap} flex items-center gap-3`}>
					<span className={`h-px ${s.rule} bg-border-strong`} aria-hidden="true" />
					<span className="text-[13px] leading-5 tracking-[0.06em] text-ink-dim">{subtitle}</span>
					<span className={`h-px ${s.rule} bg-border-strong`} aria-hidden="true" />
				</div>
			)}
		</div>
	);
}
