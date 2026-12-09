/**
 * 会话内 Markdown 表格卡片：直接包裹 markstream-react 现有 TableNode，
 * 提供 Quiet Monochrome 细线卡片容器、横向内滚动与右上角共享复制图标按钮。
 */
import { TableNode } from "markstream-react";
import { type ComponentProps, useMemo } from "react";
import { useT } from "../../i18n";
import { CopyButton } from "./message-actions";
import "./chat-markdown-cards.css";

export type ChatTableBlockProps = ComponentProps<typeof TableNode>;
export type ChatTableNode = ChatTableBlockProps["node"] & { raw?: string };

function extractNodeText(value: unknown): string {
	if (typeof value === "string") return value;
	if (!value || typeof value !== "object") return "";
	const record = value as Record<string, unknown>;
	if (Array.isArray(record.children)) {
		return record.children.map(extractNodeText).join("");
	}
	if (typeof record.content === "string") return record.content;
	if (typeof record.text === "string") return record.text;
	if (typeof record.raw === "string") return record.raw;
	return "";
}

function escapeTableCell(text: string): string {
	return text
		.replaceAll(/\r?\n+/g, " ")
		.replaceAll("|", "\\|")
		.trim();
}

function separatorForAlign(align: unknown): string {
	if (align === "center") return ":---:";
	if (align === "right") return "---:";
	if (align === "left") return ":---";
	return "---";
}

function isRawMarkdownTable(raw: string): boolean {
	const lines = raw.trim().split(/\r?\n/);
	return (
		lines.length >= 2 &&
		(lines[0]?.includes("|") ?? false) &&
		/^\s*\|?\s*:?-{2,}:?(\s*\|\s*:?-{2,}:?)*\s*\|?\s*$/.test(lines[1] ?? "")
	);
}

/** 将 TableNode 序列化为标准 GFM Markdown 表格文本。 */
export function serializeTableNode(node: ChatTableNode): string {
	const raw = typeof node.raw === "string" ? node.raw.replaceAll("\r\n", "\n").trim() : "";
	if (raw && isRawMarkdownTable(raw)) return raw;

	const headerCells = node.header?.cells ?? [];
	const rows = node.rows ?? [];
	const columnCount = Math.max(headerCells.length, ...rows.map((row) => row.cells?.length ?? 0));
	if (columnCount === 0) return raw;

	const formatRow = (cells: ReadonlyArray<unknown>): string => {
		const values: string[] = [];
		for (let i = 0; i < columnCount; i += 1) {
			values.push(escapeTableCell(extractNodeText(cells[i])));
		}
		return `| ${values.join(" | ")} |`;
	};

	const lines: string[] = [];
	const headers = headerCells.length > 0 ? headerCells : Array.from({ length: columnCount }, () => "");
	lines.push(formatRow(headers));
	const separators = Array.from({ length: columnCount }, (_, i) => separatorForAlign(headerCells[i]?.align));
	lines.push(`| ${separators.join(" | ")} |`);
	for (const row of rows) {
		lines.push(formatRow(row.cells ?? []));
	}
	return lines.join("\n");
}

export function ChatTableBlock(props: ChatTableBlockProps) {
	const t = useT();
	const markdownText = useMemo(() => serializeTableNode(props.node), [props.node]);

	return (
		<div className="chat-table-card" data-testid="chat-table-block">
			<div className="chat-card-corner-actions">
				<CopyButton
					text={markdownText}
					label={t("message.copyTable")}
					copiedLabel={t("message.copied")}
					tooltipSide="top"
					tooltipAlign="end"
					className="chat-card-copy-btn"
					testId="chat-table-copy"
				/>
			</div>
			<div className="chat-table-scroll">
				<TableNode {...props} />
			</div>
		</div>
	);
}
