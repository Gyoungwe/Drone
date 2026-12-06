interface MobileIconProps {
	size?: number;
	className?: string;
}

/** 移动端「等你定」收件箱线描图标（统一归口自 MobileTabBar / MobileDrawerNav） */
export function InboxIcon({ size = 16, className }: MobileIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.75"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={className}
			aria-hidden="true"
		>
			<polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
			<path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
		</svg>
	);
}

/** 移动端「手机互联」线描图标（统一归口自 MobileDrawerNav） */
export function PhoneIcon({ size = 16, className }: MobileIconProps) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.75"
			strokeLinecap="round"
			strokeLinejoin="round"
			className={className}
			aria-hidden="true"
		>
			<rect x="6" y="2.5" width="12" height="19" rx="2.5" />
			<line x1="12" y1="18" x2="12.01" y2="18" />
		</svg>
	);
}
