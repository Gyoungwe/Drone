/** 静态地平线小景：天文太阳 + 起伏地平线 + 蒲公英 / 石块 / 嫩枝 / 麦穗（1px 线描，全部走语义 Token） */
export function AboutHorizonVignette() {
	return (
		<svg viewBox="0 0 420 58" className="v2-set-vignette" fill="none" aria-hidden="true">
			<circle cx="356" cy="16" r="6.5" stroke="var(--color-sun-stroke)" strokeWidth="1.2" />
			<circle
				cx="356"
				cy="16"
				r="11"
				stroke="var(--color-border-strong)"
				strokeWidth="0.9"
				strokeDasharray="2 3"
			/>
			<path d="M 16 44 Q 120 34, 215 41 T 404 43" stroke="var(--color-border-strong)" strokeWidth="1.2" />
			<line x1="88" y1="40" x2="88" y2="27" stroke="var(--color-ok)" strokeWidth="1.1" />
			<circle
				cx="88"
				cy="25"
				r="3.5"
				stroke="var(--color-ink-dim)"
				strokeWidth="1"
				strokeDasharray="1.5 1.8"
			/>
			<path
				d="M 152 40 L 157 35 L 164 36.5 L 168 40 Z"
				fill="var(--color-surface)"
				stroke="var(--color-ink-faint)"
				strokeWidth="1"
			/>
			<path d="M 218 41 Q 217 33, 219 28" stroke="var(--color-ok)" strokeWidth="1.2" />
			<ellipse cx="215" cy="34" rx="3" ry="1.5" transform="rotate(-30 215 34)" fill="var(--color-ok)" />
			<ellipse cx="222" cy="32" rx="3" ry="1.5" transform="rotate(30 222 32)" fill="var(--color-ok)" />
			<path d="M 326 42 L 326 27" stroke="var(--color-ink-2)" strokeWidth="1.1" />
			<ellipse
				cx="323.5"
				cy="31"
				rx="1.4"
				ry="2.2"
				transform="rotate(-25 323.5 31)"
				fill="var(--color-stream-head)"
			/>
			<ellipse
				cx="328.5"
				cy="30"
				rx="1.4"
				ry="2.2"
				transform="rotate(25 328.5 30)"
				fill="var(--color-stream-head)"
			/>
		</svg>
	);
}
