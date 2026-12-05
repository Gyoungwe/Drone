/**
 * 品牌字标锁字（docs/design/visual-language.md「共享原语」）：
 * 等宽微标 + 语义状态点 / 紧字距 Drone 字标 / 左右 1px 对称细线锁定的副标题。
 * hero 用于启动动画；compact 供新任务首页、关于页复用。
 */
export type WordmarkStatus = "loading" | "done" | "idle";

const SIZE = {
	hero: {
		eyebrow: "mb-2 text-[12px] leading-4",
		dot: "h-2 w-2",
		title: "text-[64px] leading-[68px]",
		subtitle: "text-[15px] leading-6 tracking-[0.08em]",
		rule: "w-16",
		gap: "mt-3",
	},
	compact: {
		eyebrow: "mb-1 text-[11px] leading-4",
		dot: "h-1.5 w-1.5",
		title: "text-[26px] leading-[32px]",
		subtitle: "text-[13px] leading-5 tracking-[0.06em]",
		rule: "w-8",
		gap: "mt-1",
	},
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
				<div
					className={`${s.eyebrow} inline-flex items-center gap-2 font-mono tracking-[0.08em] text-ink-dim tabular-nums`}
				>
					<span
						className={`${s.dot} rounded-full transition-colors duration-200 ${DOT[status]}`}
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
					<span className={`${s.subtitle} text-ink-dim`}>{subtitle}</span>
					<span className={`h-px ${s.rule} bg-border-strong`} aria-hidden="true" />
				</div>
			)}
		</div>
	);
}
