import { useMemo } from "react";
import { type PopupInline, parsePopupText } from "../popup-text";

function Inlines({ inlines }: { inlines: PopupInline[] }) {
	return (
		<>
			{inlines.map((inline, i) =>
				inline.kind === "strong" ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: inline runs of one static string have no identity
					<strong key={i}>{inline.text}</strong>
				) : inline.kind === "code" ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: see above
					<code key={i} className="v2-code-inline">
						{inline.text}
					</code>
				) : (
					inline.text
				),
			)}
		</>
	);
}

/** 弹层正文：按 popup-text 的轻量 Markdown 渲染为段落 / 列表 / 代码块，统一用 V2 弹层字体与行距。 */
export function PopupText({ text, className = "" }: { text: string; className?: string }) {
	const blocks = useMemo(() => parsePopupText(text), [text]);
	if (blocks.length === 0) return null;
	return (
		<div className={`v2-text ${className}`}>
			{blocks.map((block, i) => {
				const key = `${block.kind}-${i}`;
				if (block.kind === "code")
					return (
						<pre key={key} className="v2-code-block">
							{block.text}
						</pre>
					);
				if (block.kind === "list") {
					const items = block.items.map((item, j) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: list items of one static string have no identity
						<li key={j}>
							<Inlines inlines={item} />
						</li>
					));
					return block.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>;
				}
				return (
					<p key={key}>
						<Inlines inlines={block.inlines} />
					</p>
				);
			})}
		</div>
	);
}
