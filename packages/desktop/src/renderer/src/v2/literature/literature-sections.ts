import type { PDFDocumentProxy } from "pdfjs-dist";
import { useEffect, useState } from "react";

/** 文章章节：MD 取 #/##/### 标题，PDF 取内置书签（解析到页码）。 */
export interface PaperSection {
	id: string;
	title: string;
	level: number;
	page: number | null;
}

const MAX_SECTIONS = 120;

export function extractMarkdownSections(markdown: string): PaperSection[] {
	const sections: PaperSection[] = [];
	let inFence = false;
	for (const line of markdown.split("\n")) {
		if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
		if (inFence) continue;
		const m = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
		if (!m?.[1] || !m[2]) continue;
		const title = m[2].replaceAll(/[*_`]/g, "").trim();
		if (title) sections.push({ id: `md-${sections.length}`, title, level: m[1].length, page: null });
		if (sections.length >= MAX_SECTIONS) break;
	}
	return sections;
}

type PdfOutlineNode = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>[number];

async function resolveDestPage(pdf: PDFDocumentProxy, dest: PdfOutlineNode["dest"]): Promise<number | null> {
	const explicit = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
	const ref = explicit?.[0];
	if (typeof ref === "number") return ref + 1;
	if (ref && typeof ref === "object" && "num" in ref) return (await pdf.getPageIndex(ref)) + 1;
	return null;
}

async function flattenPdfOutline(
	pdf: PDFDocumentProxy,
	nodes: readonly PdfOutlineNode[],
	level: number,
	out: PaperSection[],
): Promise<void> {
	for (const node of nodes) {
		if (out.length >= MAX_SECTIONS) return;
		const page = await resolveDestPage(pdf, node.dest).catch(() => null);
		out.push({ id: `pdf-${out.length}`, title: node.title.trim() || `#${out.length + 1}`, level, page });
		if (level < 3 && node.items.length > 0) await flattenPdfOutline(pdf, node.items, level + 1, out);
	}
}

/** 读取 PDF 书签大纲；无书签返回空数组（目录框改为页码快速导览）。 */
export function usePdfSections(pdf: PDFDocumentProxy | null): PaperSection[] {
	const [sections, setSections] = useState<PaperSection[]>([]);
	useEffect(() => {
		let cancelled = false;
		setSections([]);
		if (!pdf) return;
		void pdf
			.getOutline()
			.then(async (outline) => {
				const out: PaperSection[] = [];
				if (outline) await flattenPdfOutline(pdf, outline, 1, out);
				if (!cancelled) setSections(out);
			})
			.catch(() => {
				if (!cancelled) setSections([]);
			});
		return () => {
			cancelled = true;
		};
	}, [pdf]);
	return sections;
}
