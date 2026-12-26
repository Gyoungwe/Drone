import * as fs from "node:fs";
import { readdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import type {
	SlideDeckRecord,
	SlideDeckSnapshot,
	SlidePagePreviewResult,
	SlidePageSummary,
	SlidePptxFileSummary,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { type NshHostContext, NshHostError } from "../types";
import { assertDeckSubpath } from "./slides-store";
import {
	inlineSafeSvgImages,
	MAX_INLINE_IMAGE_BYTES,
	MAX_SLIDE_INLINE_TOTAL_BYTES,
	MAX_SVG_BYTES,
	readRegularNoFollow,
} from "./slides-svg";
import { detectRasterMagic } from "./workspace-image-thumbnail";

export { inlineSafeSvgImages, MAX_INLINE_IMAGE_BYTES, MAX_SLIDE_INLINE_TOTAL_BYTES, MAX_SVG_BYTES };

export const MAX_THUMB_CACHE_ENTRIES = 64;
export const MAX_THUMB_CACHE_BYTES = 32 * 1024 * 1024;
export const MAX_SVG_THUMB_BYTES = 2 * 1024 * 1024;

const MAX_TITLE_SCAN_BYTES = 64 * 1024;
const MAX_TAG_LEN = 16 * 1024;
const MAX_TEXT_CANDIDATES = 24;
const NATURAL_COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const TOTAL_NOTES_HEADING_RE = /^#{2,3}\s+(?:slide\s*(\d+)\b|第\s*(\d+)\s*页(?:\s|[：:.\-–—]|$))/iu;
const PAGE_COUNTER_RE =
	/^(?:(?:slide|page|p\.?|第)\s*)?\d+(?:\s*页)?(?:\s*(?:[/·\-–—]|of)\s*(?:共\s*)?\d+(?:\s*页)?)?$/iu;
const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", colon: ":" };

function decodeXmlEntities(raw: string): string {
	return raw.replaceAll(/&#x([0-9a-f]+);|&#(\d+);|&(amp|lt|gt|quot|apos|colon);/giu, (m, hex, dec, named) =>
		hex
			? String.fromCodePoint(Number.parseInt(hex, 16) & 0x10ffff)
			: dec
				? String.fromCodePoint(Number.parseInt(dec, 10) & 0x10ffff)
				: (XML_ENTITIES[String(named ?? "").toLowerCase()] ?? m),
	);
}

function findMeaningfulTagText(slice: string, tagName: string): string | null {
	const lower = slice.toLowerCase();
	const openPrefix = `<${tagName}`;
	const closeTag = `</${tagName}>`;
	let pos = 0;
	let checked = 0;
	while (pos < lower.length && checked < MAX_TEXT_CANDIDATES) {
		const start = lower.indexOf(openPrefix, pos);
		if (start < 0) return null;
		const after = lower[start + openPrefix.length];
		if (after && !/[\s/>]/u.test(after)) {
			pos = start + openPrefix.length;
			continue;
		}
		const gt = lower.indexOf(">", start + openPrefix.length);
		if (gt < 0 || gt - start > MAX_TAG_LEN) return null;
		if (slice[gt - 1] === "/") {
			pos = gt + 1;
			continue;
		}
		const end = lower.indexOf(closeTag, gt + 1);
		if (end < 0) return null;
		pos = end + closeTag.length;
		const raw = slice.slice(gt + 1, end).replaceAll(/<[^>]*>/gu, " ");
		const text = decodeXmlEntities(raw.replaceAll(/\s+/gu, " ").trim()).slice(0, 80);
		if (!text) continue;
		checked++;
		if (/[\p{L}\p{N}]/u.test(text) && !PAGE_COUNTER_RE.test(text)) return text;
	}
	return null;
}

export function extractSvgTitle(svgText: string, fallback: string): string {
	const head = svgText.length > MAX_TITLE_SCAN_BYTES ? svgText.slice(0, MAX_TITLE_SCAN_BYTES) : svgText;
	return findMeaningfulTagText(head, "title") ?? findMeaningfulTagText(head, "text") ?? fallback;
}

function sanitizeSvgForThumbnail(raw: string): string {
	let out = "";
	const lower = raw.toLowerCase();
	for (let pos = 0; pos < raw.length; ) {
		const idx = lower.indexOf("<script", pos);
		if (idx < 0) {
			out += raw.slice(pos);
			break;
		}
		out += raw.slice(pos, idx);
		const gt = lower.indexOf(">", idx + 7);
		if (gt < 0) break;
		const end = raw[gt - 1] === "/" ? gt + 1 : lower.indexOf("</script>", gt + 1);
		pos = raw[gt - 1] === "/" ? end : end < 0 ? raw.length : end + 9;
	}
	return out.replaceAll(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/giu, "");
}

async function scanPptxFiles(deckDir: string): Promise<SlidePptxFileSummary[]> {
	const out: SlidePptxFileSummary[] = [];
	const dirs: ReadonlyArray<readonly [string, string]> = [
		[deckDir, ""],
		[join(deckDir, "exports"), "exports/"],
	];
	for (const [dir, prefix] of dirs) {
		for (const f of await listRegularFilesInSubdir(dir, ".pptx")) {
			out.push({ name: f.name, relativePath: `${prefix}${f.name}`, sizeBytes: f.size, updatedAt: f.mtimeMs });
		}
	}
	return out.sort(
		(a, b) => b.updatedAt - a.updatedAt || NATURAL_COLLATOR.compare(a.relativePath, b.relativePath),
	);
}

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

async function listRegularFilesInSubdir(
	dir: string,
	ext: string,
): Promise<Array<{ name: string; fullPath: string; mtimeMs: number; size: number }>> {
	if (!fs.existsSync(dir)) return [];
	const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
	const out: Array<{ name: string; fullPath: string; mtimeMs: number; size: number }> = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		if (entry.name.startsWith(".") || entry.isSymbolicLink() || !entry.isFile()) continue;
		if (extname(entry.name).toLowerCase() !== ext) continue;
		const fullPath = resolve(dir, entry.name);
		const st = fs.lstatSync(fullPath, { throwIfNoEntry: false });
		if (st?.isFile() && !st.isSymbolicLink()) {
			out.push({ name: entry.name, fullPath, mtimeMs: Math.trunc(st.mtimeMs), size: st.size });
		}
	}
	return out;
}

function extractLeadingPageNumber(stem: string): number | null {
	const hit = /(?:slide|page)?[_-]?0*(\d+)/iu.exec(stem)?.[1];
	const num = hit ? Number.parseInt(hit, 10) : Number.NaN;
	return Number.isFinite(num) && num > 0 ? num : null;
}

export function parseTotalNotesSection(totalText: string, index: number): string {
	let collecting = false;
	const collected: string[] = [];
	for (const line of totalText.replaceAll("\r\n", "\n").split("\n")) {
		const m = TOTAL_NOTES_HEADING_RE.exec(line.trim());
		if (m) {
			if (collecting) break;
			collecting = Number.parseInt(m[1] ?? m[2] ?? "", 10) === index;
		} else if (collecting) collected.push(line);
	}
	return collected.join("\n").trim();
}

export async function scanDeckArtifacts(deck: SlideDeckRecord, revision: number): Promise<SlideDeckSnapshot> {
	const finalSvgs = await listRegularFilesInSubdir(join(deck.deckDir, "svg_final"), ".svg");
	const draftSvgs =
		finalSvgs.length > 0 ? [] : await listRegularFilesInSubdir(join(deck.deckDir, "svg_output"), ".svg");
	const rootSvgs =
		finalSvgs.length === 0 && draftSvgs.length === 0
			? (await listRegularFilesInSubdir(deck.deckDir, ".svg")).filter((f) => f.name.startsWith("slide_"))
			: [];
	const stage: "final" | "draft" = finalSvgs.length > 0 ? "final" : "draft";
	const subdirPrefix = finalSvgs.length > 0 ? "svg_final/" : draftSvgs.length > 0 ? "svg_output/" : "";
	const svgs = (finalSvgs.length > 0 ? finalSvgs : draftSvgs.length > 0 ? draftSvgs : rootSvgs).sort((a, b) =>
		NATURAL_COLLATOR.compare(a.name, b.name),
	);
	const reviewPngs = await listRegularFilesInSubdir(join(deck.deckDir, "review"), ".png");
	const reviewByStem = new Map<string, string>();
	const reviewByNum = new Map<number, string>();
	for (const f of reviewPngs) {
		const stem = f.name.slice(0, -4).toLowerCase();
		reviewByStem.set(stem, `review/${f.name}`);
		const num = extractLeadingPageNumber(stem);
		if (num !== null && !reviewByNum.has(num)) reviewByNum.set(num, `review/${f.name}`);
	}
	const notesDir = join(deck.deckDir, "notes");
	const noteFiles = [
		...(await listRegularFilesInSubdir(notesDir, ".md")),
		...(await listRegularFilesInSubdir(notesDir, ".txt")),
	];
	const noteByStem = new Map<string, string>();
	for (const nf of noteFiles) {
		const stem = nf.name.slice(0, -extname(nf.name).length).toLowerCase();
		if (stem !== "total" && !noteByStem.has(stem)) noteByStem.set(stem, `notes/${nf.name}`);
	}
	const hasTotalNotes = noteFiles.some((f) => f.name.toLowerCase() === "total.md");
	const slides: SlidePageSummary[] = svgs.map((f, i) => {
		const id = f.name.slice(0, -4);
		const lower = id.toLowerCase();
		let title = id;
		try {
			title = extractSvgTitle(readRegularNoFollow(f.fullPath, MAX_SVG_BYTES).toString("utf8"), id);
		} catch {
			// Fallback to file stem if SVG is unreadable or oversized.
		}
		const pageNum = extractLeadingPageNumber(lower) ?? i + 1;
		const reviewPngRelativePath = reviewByStem.get(lower) ?? reviewByNum.get(pageNum);
		const noteRelativePath = noteByStem.get(lower);
		return {
			index: i + 1,
			id,
			title,
			stage,
			svgRelativePath: `${subdirPrefix}${f.name}`,
			...(reviewPngRelativePath ? { reviewPngRelativePath } : {}),
			...(noteRelativePath ? { noteRelativePath } : {}),
			hasNote: Boolean(noteRelativePath || hasTotalNotes),
			updatedAt: f.mtimeMs,
		};
	});
	const pptxFiles = await scanPptxFiles(deck.deckDir);
	const specStat = fs.lstatSync(join(deck.deckDir, "design_spec.md"), { throwIfNoEntry: false });
	const hasDesignSpec = Boolean(specStat?.isFile() && !specStat.isSymbolicLink());
	return { deck, slides, pptxFiles, hasDesignSpec, revision };
}

export async function readSlidePreview(
	ctx: NshHostContext,
	deck: SlideDeckRecord,
	index: number,
	revision: number,
): Promise<SlidePagePreviewResult> {
	const snapshot = await scanDeckArtifacts(deck, revision);
	const page = snapshot.slides.find((s) => s.index === index);
	if (!page) fail("NOT_FOUND", `Slide #${index} not found in deck ${deck.id}`);
	const svgAbsPath = await assertDeckSubpath(ctx, deck, page.svgRelativePath);
	const rawSvg = readRegularNoFollow(svgAbsPath, MAX_SVG_BYTES).toString("utf8");
	const svgContent = await inlineSafeSvgImages(ctx, deck, svgAbsPath, rawSvg);
	const reviewPngAbsolutePath = page.reviewPngRelativePath
		? await assertDeckSubpath(ctx, deck, page.reviewPngRelativePath)
		: undefined;
	let noteContent = "";
	let noteSource: "file" | "total" | "none" = "none";
	if (page.noteRelativePath) {
		const notePath = await assertDeckSubpath(ctx, deck, page.noteRelativePath);
		noteContent = readRegularNoFollow(notePath, 256 * 1024).toString("utf8");
		noteSource = "file";
	} else if (fs.existsSync(join(deck.deckDir, "notes", "total.md"))) {
		const totalPath = await assertDeckSubpath(ctx, deck, "notes/total.md");
		const parsed = parseTotalNotesSection(readRegularNoFollow(totalPath, 512 * 1024).toString("utf8"), index);
		if (parsed) {
			noteContent = parsed;
			noteSource = "total";
		}
	}
	return {
		deckId: deck.id,
		index,
		svgRelativePath: page.svgRelativePath,
		svgContent,
		...(reviewPngAbsolutePath ? { reviewPngAbsolutePath } : {}),
		noteContent,
		noteSource,
		revision,
	};
}

export interface SlideThumbnailCache {
	readThumbnail(
		ctx: NshHostContext,
		deck: SlideDeckRecord,
		index: number,
		revision: number,
	): Promise<{ readonly dataUrl: string | null; readonly fallbackTitle: string }>;
	clear(): void;
	size(): { readonly entries: number; readonly bytes: number };
}

async function loadThumbDataUrl(
	ctx: NshHostContext,
	deck: SlideDeckRecord,
	filePath: string,
	kind: "png" | "svg",
): Promise<string | null> {
	if (kind === "png") {
		const buf = readRegularNoFollow(filePath, MAX_INLINE_IMAGE_BYTES);
		const mime = detectRasterMagic(buf);
		return mime ? `data:${mime};base64,${buf.toString("base64")}` : null;
	}
	try {
		const rawSvg = readRegularNoFollow(filePath, MAX_SVG_THUMB_BYTES).toString("utf8");
		const inlined = await inlineSafeSvgImages(ctx, deck, filePath, rawSvg);
		const buf = Buffer.from(sanitizeSvgForThumbnail(inlined), "utf8");
		if (buf.byteLength > MAX_SVG_THUMB_BYTES) return null;
		return `data:image/svg+xml;base64,${buf.toString("base64")}`;
	} catch {
		return null;
	}
}

export function createSlideThumbnailCache(
	maxEntries = MAX_THUMB_CACHE_ENTRIES,
	maxBytes = MAX_THUMB_CACHE_BYTES,
): SlideThumbnailCache {
	const cache = new Map<string, { readonly dataUrl: string; readonly bytes: number }>();
	let totalBytes = 0;

	const put = (key: string, dataUrl: string) => {
		const bytes = Buffer.byteLength(dataUrl, "utf8");
		if (bytes > maxBytes) return;
		const existing = cache.get(key);
		if (existing) {
			totalBytes -= existing.bytes;
			cache.delete(key);
		}
		while (cache.size >= maxEntries || totalBytes + bytes > maxBytes) {
			const oldestKey = cache.keys().next().value;
			if (oldestKey === undefined) break;
			const oldest = cache.get(oldestKey);
			if (oldest) totalBytes -= oldest.bytes;
			cache.delete(oldestKey);
		}
		cache.set(key, { dataUrl, bytes });
		totalBytes += bytes;
	};

	return {
		async readThumbnail(ctx, deck, index, revision) {
			const page = (await scanDeckArtifacts(deck, revision)).slides.find((s) => s.index === index);
			if (!page) fail("NOT_FOUND", `Slide #${index} not found in deck ${deck.id}`);
			const kind: "png" | "svg" = page.reviewPngRelativePath ? "png" : "svg";
			const targetPath = await assertDeckSubpath(
				ctx,
				deck,
				page.reviewPngRelativePath ?? page.svgRelativePath,
			);
			const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
			const maxSize = kind === "png" ? MAX_INLINE_IMAGE_BYTES : MAX_SVG_THUMB_BYTES;
			if (!st || st.isSymbolicLink() || !st.isFile() || st.size > maxSize) {
				return { dataUrl: null, fallbackTitle: page.title };
			}
			const key = `${deck.id}:${kind}:${targetPath}:${Math.trunc(st.mtimeMs)}:${st.size}`;
			const hit = cache.get(key);
			if (hit) {
				cache.delete(key);
				cache.set(key, hit);
				return { dataUrl: hit.dataUrl, fallbackTitle: page.title };
			}
			const dataUrl = await loadThumbDataUrl(ctx, deck, targetPath, kind);
			if (dataUrl) put(key, dataUrl);
			return { dataUrl, fallbackTitle: page.title };
		},
		clear: () => {
			cache.clear();
			totalBytes = 0;
		},
		size: () => ({ entries: cache.size, bytes: totalBytes }),
	};
}
