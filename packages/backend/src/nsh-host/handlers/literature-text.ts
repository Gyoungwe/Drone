import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { atomicWriteFile } from "../../atomic-write";
import type {
	LiteratureAskOptions,
	LiteratureCitation,
	LiteratureOutlineItem,
	LiteratureRecord,
	LiteratureSearchHit,
	NshHostContext,
} from "../types";
import {
	assertNoSymlinks,
	literatureFilesDir,
	openPdfDocument,
	pageCachePath,
	readRecordPdf,
	resolveRecordSha,
} from "./literature-pdf";

const HEADING_RE =
	/^(?:(?:\d+(?:\.\d+)*\.?\s+)[A-Z\u4e00-\u9fff].{2,70}|(?:Abstract|Introduction|Background|Methods?|Materials and Methods|Results?|Discussion|Conclusions?|References?|Acknowledgements?|摘要|引言|背景|方法|材料与方法|结果|讨论|结论|参考文献))$/i;

interface RawOutlineNode {
	title?: string;
	dest?: unknown;
	items?: RawOutlineNode[];
}

export async function extractPdfPages(
	ctx: NshHostContext,
	record: LiteratureRecord,
): Promise<{ pageCount: number; pages: string[] }> {
	const sha = resolveRecordSha(record);
	if (sha) {
		const cacheFile = pageCachePath(ctx, sha);
		if (existsSync(cacheFile)) {
			try {
				await assertNoSymlinks([cacheFile]);
				const cached = JSON.parse(await readFile(cacheFile, "utf8")) as { pages?: unknown };
				if (Array.isArray(cached.pages) && cached.pages.every((p) => typeof p === "string")) {
					return { pageCount: cached.pages.length, pages: cached.pages };
				}
			} catch {
				// Rebuild cache if unreadable
			}
		}
	}
	const data = await readRecordPdf(ctx, record);
	const { task } = await openPdfDocument(data);
	try {
		const doc = await task.promise;
		const pages: string[] = [];
		for (let i = 1; i <= doc.numPages; i += 1) {
			const page = await doc.getPage(i);
			const content = await page.getTextContent();
			const text = content.items
				.flatMap((item) => ("str" in item ? [item.str] : []))
				.join(" ")
				.replaceAll(/\s+/g, " ")
				.trim();
			pages.push(text);
		}
		if (sha) {
			await mkdir(literatureFilesDir(ctx), { recursive: true }).catch(() => undefined);
			await atomicWriteFile(pageCachePath(ctx, sha), JSON.stringify({ pageCount: pages.length, pages }), {
				mode: 0o600,
			}).catch(() => undefined);
		}
		return { pageCount: pages.length, pages };
	} finally {
		await task.destroy();
	}
}

function heuristicOutline(pages: readonly string[]): LiteratureOutlineItem[] {
	const fallback: LiteratureOutlineItem[] = [];
	for (let i = 0; i < pages.length && fallback.length < 32; i += 1) {
		const segments = (pages[i] ?? "").split(/(?<=[.。!?])\s+|\s{2,}/);
		for (const seg of segments) {
			const trimmed = seg.trim();
			if (trimmed.length >= 3 && trimmed.length <= 80 && HEADING_RE.test(trimmed)) {
				fallback.push({ title: trimmed, page: i + 1, level: 1 });
				if (fallback.length >= 32) break;
			}
		}
	}
	return fallback;
}

export async function extractOutline(
	ctx: NshHostContext,
	record: LiteratureRecord,
): Promise<LiteratureOutlineItem[]> {
	if (record.previewKind !== "pdf") return [];
	const data = await readRecordPdf(ctx, record);
	const { task } = await openPdfDocument(data);
	const items: LiteratureOutlineItem[] = [];
	try {
		const doc = await task.promise;
		const outline = (await doc.getOutline().catch(() => null)) as RawOutlineNode[] | null;
		const resolvePage = async (dest: unknown): Promise<number> => {
			const arr =
				typeof dest === "string"
					? await doc.getDestination(dest).catch(() => null)
					: Array.isArray(dest)
						? dest
						: null;
			const ref = arr?.[0];
			if (!ref) return 1;
			if (typeof ref === "number") return Math.max(1, ref + 1);
			const idx = await doc.getPageIndex(ref as Parameters<typeof doc.getPageIndex>[0]).catch(() => 0);
			return Math.max(1, idx + 1);
		};
		const walk = async (nodes: RawOutlineNode[], level: number): Promise<void> => {
			for (const node of nodes) {
				const title = typeof node.title === "string" ? node.title.trim() : "";
				if (title) items.push({ title: title.slice(0, 200), page: await resolvePage(node.dest), level });
				if (node.items?.length && level < 5 && items.length < 128) await walk(node.items, level + 1);
			}
		};
		if (outline?.length) {
			await walk(outline, 1);
			if (items.length) return items;
		}
	} finally {
		await task.destroy();
	}
	return heuristicOutline((await extractPdfPages(ctx, record)).pages);
}

export async function searchInPaper(
	ctx: NshHostContext,
	record: LiteratureRecord,
	rawQuery: unknown,
): Promise<LiteratureSearchHit[]> {
	const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
	if (!query) return [];
	const needle = query.toLowerCase();
	const pages =
		record.previewKind === "pdf"
			? (await extractPdfPages(ctx, record)).pages
			: [[record.title, record.abstractEn, record.abstractZh].filter(Boolean).join("\n")];
	const hits: LiteratureSearchHit[] = [];
	for (let i = 0; i < pages.length; i += 1) {
		const text = pages[i] ?? "";
		const lower = text.toLowerCase();
		const first = lower.indexOf(needle);
		if (first < 0) continue;
		let matchCount = 0;
		let pos = first;
		while (pos >= 0) {
			matchCount += 1;
			pos = lower.indexOf(needle, pos + needle.length);
		}
		const start = Math.max(0, first - 60);
		const end = Math.min(text.length, first + needle.length + 120);
		const snippet = `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
		hits.push({ page: i + 1, snippet, matchCount });
	}
	return hits;
}

function tokenizeQuery(query: string): string[] {
	const tokens = new Set<string>();
	for (const word of query.toLowerCase().split(/[^a-z0-9\u4e00-\u9fff]+/)) {
		if (word.length >= 2) tokens.add(word);
		if (/[\u4e00-\u9fff]{3,}/.test(word)) {
			for (let i = 0; i < word.length - 1; i += 1) tokens.add(word.slice(i, i + 2));
		}
	}
	return [...tokens];
}

function pickRelevantPages(
	pages: readonly string[],
	question: string,
	options?: LiteratureAskOptions,
): Array<{ page: number; text: string }> {
	const tokens = tokenizeQuery(`${question} ${options?.passage ?? ""}`);
	const scored = pages.map((text, idx) => {
		const lower = text.toLowerCase();
		const score = tokens.reduce((sum, t) => sum + (lower.includes(t) ? 1 : 0), 0);
		return { page: idx + 1, text, score };
	});
	const picked = new Map<number, string>();
	if (options?.page && options.page >= 1 && options.page <= pages.length) {
		picked.set(options.page, pages[options.page - 1] ?? "");
	}
	for (const entry of scored.sort((a, b) => b.score - a.score || a.page - b.page)) {
		if (picked.size >= 4) break;
		if (!picked.has(entry.page) && (entry.score > 0 || picked.size === 0)) picked.set(entry.page, entry.text);
	}
	return [...picked.entries()].sort((a, b) => a[0] - b[0]).map(([page, text]) => ({ page, text }));
}

export async function buildAskContext(
	ctx: NshHostContext,
	record: LiteratureRecord,
	question: string,
	options?: LiteratureAskOptions,
): Promise<{ prompt: string; selectedPages: Array<{ page: number; snippet: string }> }> {
	const selectedPages: Array<{ page: number; snippet: string }> = [];
	const sections: string[] = [];
	const abstract = [record.abstractEn, record.abstractZh].filter(Boolean).join("\n");
	if (abstract) sections.push(`Abstract:\n${abstract.slice(0, 700)}`);
	if (record.previewKind === "pdf") {
		const extracted = await extractPdfPages(ctx, record).catch(() => null);
		if (extracted?.pages.length) {
			const excerpts: string[] = [];
			for (const { page, text } of pickRelevantPages(extracted.pages, question, options)) {
				const clipped = text.slice(0, 520);
				if (!clipped) continue;
				excerpts.push(`[p.${page}] ${clipped}`);
				selectedPages.push({ page, snippet: clipped.slice(0, 140) });
			}
			if (excerpts.length)
				sections.push(`Paper excerpts (cite page numbers as [p.N]):\n${excerpts.join("\n")}`);
		}
	}
	if (options?.passage?.trim()) sections.push(`Selected passage:\n${options.passage.trim().slice(0, 600)}`);
	const history = (options?.history ?? []).slice(-12);
	if (history.length) {
		const lines = history.map(
			(turn) => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.text.slice(0, 220)}`,
		);
		sections.push(`Recent conversation:\n${lines.join("\n")}`);
	}
	sections.push(
		`Question: ${question.trim()}\nPlease answer based on the paper content and cite relevant pages using [p.N].`,
	);
	return { prompt: sections.join("\n\n").slice(0, 3950), selectedPages };
}

export function extractCitations(
	answer: string,
	record: LiteratureRecord,
	selectedPages: ReadonlyArray<{ page: number; snippet: string }>,
): LiteratureCitation[] {
	const pageMap = new Map(selectedPages.map((p) => [p.page, p.snippet]));
	const cited = new Set<number>();
	for (const match of answer.matchAll(/(?:\[p\.?\s*(\d+)\]|p\.?\s*(\d+)|第\s*(\d+)\s*页)/gi)) {
		const num = Number(match[1] ?? match[2] ?? match[3]);
		if (Number.isSafeInteger(num) && num >= 1) cited.add(num);
	}
	if (cited.size > 0) {
		return [...cited]
			.sort((a, b) => a - b)
			.map((page) => ({
				page,
				label: `p.${page}`,
				...(pageMap.has(page) ? { snippet: pageMap.get(page) } : {}),
			}));
	}
	if (selectedPages.length > 0) {
		return selectedPages.map((item) => ({ page: item.page, label: `p.${item.page}`, snippet: item.snippet }));
	}
	return [{ label: record.doi || record.title }];
}
