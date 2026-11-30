import { useId, useState } from "react";
import { useT } from "../../i18n";

/**
 * 岗位说明正文预览：按纯文本显示（React 文本节点，不渲染 Markdown、不识别链接、不解析 HTML），
 * 可滚动、可展开全文。正文来自定义文件，可能是助手写的，所以上方总有一句提醒（由调用方决定是否显示）。
 */
export function BotPromptPreview({ text, warning }: { text: string; warning?: string }) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const bodyId = useId();
	const titleId = useId();
	return (
		<section className="mt-2" aria-labelledby={titleId}>
			{warning && (
				<p className="mb-2 rounded-lg border border-warn/40 bg-warn/5 px-2 py-2 text-[12px] text-warn">
					{warning}
				</p>
			)}
			<div className="flex items-center gap-2">
				<h4 id={titleId} className="text-[12px] font-medium text-ink-dim">
					{t("bots.preview.title")}
				</h4>
				<button
					type="button"
					className="ml-auto rounded px-2 text-[11px] text-ink-faint hover:bg-hover hover:text-ink"
					aria-expanded={expanded}
					aria-controls={bodyId}
					onClick={() => setExpanded((value) => !value)}
				>
					{expanded ? t("bots.preview.collapse") : t("bots.preview.expand")}
				</button>
			</div>
			<pre
				id={bodyId}
				className={`mt-1 overflow-y-auto rounded-lg bg-hover p-2 font-sans text-[12px] leading-relaxed break-words whitespace-pre-wrap text-ink-2 select-text ${
					expanded ? "max-h-[60vh]" : "max-h-32"
				}`}
				data-testid="bot-prompt-preview"
				// biome-ignore lint/a11y/noNoninteractiveTabindex: 可滚动区域要能用键盘滚动
				tabIndex={0}
			>
				{text.trim() ? text : t("bots.preview.empty")}
			</pre>
		</section>
	);
}
