import type { ReactNode } from "react";

/**
 * Page title block: H1 (20px/600) + one 13px line of description + primary actions on the right.
 * Tabs, when a page has them, go in `tabs` so they always sit under the title.
 */
export function PageHeader({
	title,
	description,
	actions,
	tabs,
}: {
	title: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	tabs?: ReactNode;
}) {
	return (
		<header className="mb-6">
			<div className="flex flex-wrap items-start justify-between gap-4">
				<div className="min-w-0">
					<h1 className="text-xl font-semibold tracking-[-0.01em] text-ink">{title}</h1>
					{description ? (
						<p className="mt-2 max-w-2xl truncate text-[13px] leading-relaxed text-ink-dim">{description}</p>
					) : null}
				</div>
				{actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
			</div>
			{tabs ? <div className="mt-5 border-b border-border">{tabs}</div> : null}
		</header>
	);
}
