import { constants, existsSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "../../atomic-write";
import { droneDir } from "../../storage/drone-dir";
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
import { extractStructuredPageLayout } from "./literature-pdf-layout";

const PAGE_CACHE_FORMAT_VERSION = 2;

const HEADING_RE =
	/^(?:(?:\d+(?:\.\d+)*\.?\s+)[A-Z\u4e00-\u9fff].{2,70}|(?:Abstract|Introduction|Background|Methods?|Materials and Methods|Results?|Discussion|Conclusions?|References?|Acknowledgements?|摘要|引言|背景|方法|材料与方法|结果|讨论|结论|参考文献))$/i;
const MAX_EXTRACTED_PAGES = 500;
const MAX_CHARS_PER_PAGE = 16_000;
const MAX_TOTAL_CACHE_CHARS = 2_000_000;
const MAX_CACHE_FILE_BYTES = 8 * 1024 * 1024;
const MAX_ASK_PROMPT_CHARS = 3950;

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
	const filesDir = literatureFilesDir(ctx);
	const managedAncestors = [droneDir(ctx.agentDir), join(droneDir(ctx.agentDir), "nsh"), filesDir];
	if (sha) {
		const cacheFile = pageCachePath(ctx, sha);
		if (existsSync(cacheFile)) {
			try {
				await assertNoSymlinks([...managedAncestors, cacheFile]);
				const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
				const handle = await open(cacheFile, flags);
				try {
					const statInfo = await handle.stat();
					if (statInfo.isFile() && statInfo.size <= MAX_CACHE_FILE_BYTES) {
						const cached = JSON.parse(await handle.readFile("utf8")) as {
							formatVersion?: unknown;
							pages?: unknown;
						};
						if (
							cached.formatVersion === PAGE_CACHE_FORMAT_VERSION &&
							Array.isArray(cached.pages) &&
							cached.pages.every((p) => typeof p === "string")
						) {
							return { pageCount: cached.pages.length, pages: cached.pages };
						}
					}
				} finally {
					await handle.close();
				}
			} catch {
				// Rebuild cache if unreadable
			}
		}
	}
	const data = await readRecordPdf(ctx, record);
	const { pdf, task } = await openPdfDocument(data);
	try {
		const doc = await task.promise;
		const pages: string[] = [];
		const maxPages = Math.min(doc.numPages, MAX_EXTRACTED_PAGES);
		let totalChars = 0;
		for (let i = 1; i <= maxPages; i += 1) {
			const page = await doc.getPage(i);
			try {
				const content = await page.getTextContent();
				const viewport = page.getViewport({ scale: 1 });
				const remaining = Math.max(0, MAX_TOTAL_CACHE_CHARS - totalChars);
				const structured =
					remaining > 0 ? extractStructuredPageLayout(content, viewport, pdf.Util?.transform).text : "";
				const text = structured.slice(0, Math.min(MAX_CHARS_PER_PAGE, remaining));
				totalChars += text.length;
				pages.push(text);
			} finally {
				page.cleanup();
			}
		}
		if (sha) {
			const cacheFile = pageCachePath(ctx, sha);
			try {
				await assertNoSymlinks([...managedAncestors, cacheFile]);
				await mkdir(filesDir, { recursive: true });
				await atomicWriteFile(
					cacheFile,
					JSON.stringify({ formatVersion: PAGE_CACHE_FORMAT_VERSION, pageCount: pages.length, pages }),
					{
						mode: 0o600,
					},
				);
			} catch {
				// Skip cache write if managed path is unsafe or unwritable
			}
		}
		return { pageCount: pages.length, pages };
	} finally {
		await task.destroy().catch(() => undefined);
	}
}

function heuristicOutline(pages: readonly string[]): LiteratureOutlineItem[] {
	const fallback: LiteratureOutlineItem[] = [];
	for (let i = 0; i < pages.length && fallback.length < 32; i += 1) {
		const segments = (pages[i] ?? "").split(/\n+|(?<=[.。!?])\s+|\s{2,}/);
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
	const data = await readRecordPdf(ctx, record).catch(() => null);
	if (!data) return [];
	let task: Awaited<ReturnType<typeof openPdfDocument>>["task"] | null = null;
	const items: LiteratureOutlineItem[] = [];
	try {
		({ task } = await openPdfDocument(data));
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
	} catch {
		return [];
	} finally {
		if (task) await task.destroy().catch(() => undefined);
	}
	const extracted = await extractPdfPages(ctx, record).catch(() => null);
	return extracted ? heuristicOutline(extracted.pages) : [];
}

export async function searchInPaper(
	ctx: NshHostContext,
	record: LiteratureRecord,
	rawQuery: unknown,
): Promise<LiteratureSearchHit[]> {
	const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
	if (!query) return [];
	const needle = query.toLowerCase();
	const fallbackPages = [[record.title, record.abstractEn, record.abstractZh].filter(Boolean).join("\n")];
	const extracted =
		record.previewKind === "pdf" ? await extractPdfPages(ctx, record).catch(() => null) : null;
	const pages = extracted?.pages.length ? extracted.pages : fallbackPages;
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

function normalizeAskHistory(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const lines: string[] = [];
	for (const item of raw.slice(-12)) {
		if (!item || typeof item !== "object") continue;
		const rec = item as { role?: unknown; text?: unknown };
		if (typeof rec.text === "string" && rec.text.trim()) {
			const label = rec.role === "assistant" ? "Assistant" : "User";
			lines.push(`${label}: ${rec.text.trim().slice(0, 220)}`);
		}
	}
	return lines;
}

export async function buildAskContext(
	ctx: NshHostContext,
	record: LiteratureRecord,
	question: string,
	options?: LiteratureAskOptions,
): Promise<{ prompt: string; selectedPages: Array<{ page: number; snippet: string }> }> {
	const selectedPages: Array<{ page: number; snippet: string }> = [];
	const passage = typeof options?.passage === "string" ? options.passage.trim() : "";
	const pageNum =
		typeof options?.page === "number" && Number.isSafeInteger(options.page) && options.page >= 1
			? options.page
			: undefined;
	const questionBlock = `Question: ${question.trim().slice(0, 600)}\nPlease answer based on the paper content and cite relevant pages using [p.N].`;
	const candidates: string[] = [];
	if (record.previewKind === "pdf") {
		const extracted = await extractPdfPages(ctx, record).catch(() => null);
		if (extracted?.pages.length) {
			const excerpts: string[] = [];
			for (const { page, text } of pickRelevantPages(extracted.pages, question, {
				...(passage ? { passage } : {}),
				...(pageNum ? { page: pageNum } : {}),
			})) {
				const clipped = text.slice(0, 520);
				if (!clipped) continue;
				excerpts.push(`[p.${page}] ${clipped}`);
				selectedPages.push({ page, snippet: clipped.slice(0, 140) });
			}
			if (excerpts.length)
				candidates.push(`Paper excerpts (cite page numbers as [p.N]):\n${excerpts.join("\n")}`);
		}
	}
	if (passage) candidates.push(`Selected passage:\n${passage.slice(0, 600)}`);
	const abstract = [record.abstractEn, record.abstractZh].filter(Boolean).join("\n");
	if (abstract) candidates.push(`Abstract:\n${abstract.slice(0, 600)}`);
	const historyLines = normalizeAskHistory(options?.history);
	if (historyLines.length) candidates.push(`Recent conversation:\n${historyLines.join("\n")}`);

	const budgetForContext = Math.max(0, MAX_ASK_PROMPT_CHARS - questionBlock.length - 2);
	const fitted: string[] = [];
	let used = 0;
	for (const block of candidates) {
		const sepLen = fitted.length > 0 ? 2 : 0;
		const remain = budgetForContext - used - sepLen;
		if (remain <= 24) break;
		const clipped = block.length <= remain ? block : block.slice(0, remain);
		fitted.push(clipped);
		used += sepLen + clipped.length;
	}
	fitted.push(questionBlock);
	return { prompt: fitted.join("\n\n"), selectedPages };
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
