import { useState } from "react";
import { useT } from "../../i18n";
import "./items-panel.css";

const DEFAULT_CLAMP_THRESHOLD = 96;

export interface ClampableTextProps {
	text: string;
	prefix?: string;
	prefixClassName?: string;
	className?: string;
	threshold?: number;
	mobile?: boolean;
	testId?: string;
}

/**
 * 长段说明/问题文本的两行折叠阅读组件：
 * 超过阈值或包含多行换行时默认 2 行截断（全文保留在 DOM 供读屏与搜索），点击「展开全文 / 收起」切换。
 */
export function ClampableText({
	text,
	prefix,
	prefixClassName = "v2-item-label",
	className = "",
	threshold = DEFAULT_CLAMP_THRESHOLD,
	mobile = false,
	testId,
}: ClampableTextProps) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const needsClamp = text.length > threshold || text.includes("\n");

	if (!needsClamp) {
		return (
			<p className={className} data-testid={testId}>
				{prefix && <span className={prefixClassName}>{prefix}</span>}
				{text}
			</p>
		);
	}

	return (
		<div className="v2-clamp-wrap">
			<p
				className={`${className} v2-clamp-text${expanded ? " is-expanded" : ""}`.trim()}
				data-testid={testId}
				data-clamped={expanded ? "false" : "true"}
			>
				{prefix && <span className={prefixClassName}>{prefix}</span>}
				{text}
			</p>
			<button
				type="button"
				className={`v2-clamp-toggle${mobile ? " is-mobile" : ""}`}
				aria-expanded={expanded}
				data-testid={testId ? `${testId}-toggle` : "v2-clamp-toggle"}
				onClick={() => setExpanded((prev) => !prev)}
			>
				{expanded ? t("home.items.collapseText") : t("home.items.expandText")}
			</button>
		</div>
	);
}
