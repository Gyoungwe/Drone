import type { ReactNode } from "react";
import "./primitives.css";

export type InlineBannerTone = "info" | "warn" | "err" | "ok";

export interface InlineBannerProps {
	tone?: InlineBannerTone;
	title?: ReactNode;
	actions?: ReactNode;
	className?: string;
	testId?: string;
	children?: ReactNode;
}

/** 页内横幅原语（10px 圆角 var(--radius-lg)，基于 <aside role="status|alert">）。 */
export function InlineBanner({
	tone = "info",
	title,
	actions,
	className,
	testId,
	children,
}: InlineBannerProps) {
	const role = tone === "err" || tone === "warn" ? "alert" : "status";
	return (
		<aside
			role={role}
			data-tone={tone}
			data-testid={testId}
			className={`v2-banner v2-banner--${tone}${className ? ` ${className}` : ""}`}
		>
			<span className="v2-banner-dot" aria-hidden="true" />
			<div className="v2-banner-main">
				{title && <div className="v2-banner-title">{title}</div>}
				{children && <div className="v2-banner-body">{children}</div>}
			</div>
			{actions && <div className="v2-banner-actions">{actions}</div>}
		</aside>
	);
}
