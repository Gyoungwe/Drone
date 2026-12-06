import MarkdownRender from "markstream-react";

export interface StaticMarkdownProps {
	content: string;
	/** 是否已完成（静态文档默认 true；流式片段可传 false）。 */
	final?: boolean;
}

/**
 * 统一的静态/轻量 Markdown 渲染入口：
 * 固定 `fade={false}` 与 `deferNodesUntilVisible={false}`，消除 markstream 占位条残影并避免各处裸调。
 */
export function StaticMarkdown({ content, final = true }: StaticMarkdownProps) {
	return <MarkdownRender content={content} final={final} fade={false} deferNodesUntilVisible={false} />;
}
