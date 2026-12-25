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
	extractSvgTitle,
	inlineSafeSvgImages,
	MAX_INLINE_IMAGE_BYTES,
	MAX_SLIDE_INLINE_TOTAL_BYTES,
	MAX_SVG_BYTES,
	readRegularNoFollow,
} from "./slides-svg";
import { detectRasterMagic } from "./workspace-image-thumbnail";

export {
	extractSvgTitle,
	inlineSafeSvgImages,
	MAX_INLINE_IMAGE_BYTES,
	MAX_SLIDE_INLINE_TOTAL_BYTES,
	MAX_SVG_BYTES,
};

export const MAX_THUMB_CACHE_ENTRIES = 64;
export const MAX_THUMB_CACHE_BYTES = 32 * 1024 * 1024;

const NATURAL_COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const TOTAL_NOTES_HEADING_RE = /^#{2,3}\s+(?:slide\s*(\d+)\b|第\s*(\d+)\s*页(?:\s|[：:.\-–—]|$))/iu;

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
	if (!hit) return null;
	const num = Number.parseInt(hit, 10);
	return Number.isFinite(num) && num > 0 ? num : null;
}

export function parseTotalNotesSection(totalText: string, index: number): string {
	const lines = totalText.replaceAll("\r\n", "\n").split("\n");
	let collecting = false;
	const collected: string[] = [];
	for (const line of lines) {
		const m = TOTAL_NOTES_HEADING_RE.exec(line.trim());
		if (m) {
			const num = Number.parseInt(m[1] ?? m[2] ?? "", 10);
			if (collecting) break;
			if (num === index) {
				collecting = true;
			}
		} else if (collecting) {
			collected.push(line);
		}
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
	const pptxFiles: SlidePptxFileSummary[] = (await listRegularFilesInSubdir(deck.deckDir, ".pptx"))
		.sort((a, b) => b.mtimeMs - a.mtimeMs)
		.map((f) => ({ name: f.name, relativePath: f.name, sizeBytes: f.size, updatedAt: f.mtimeMs }));
	const specStat = fs.lstatSync(join(deck.deckDir, "design_spec.md"), { throwIfNoEntry: false });
	return {
		deck,
		slides,
		pptxFiles,
		hasDesignSpec: Boolean(specStat?.isFile() && !specStat.isSymbolicLink()),
		revision,
	};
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
			const snapshot = await scanDeckArtifacts(deck, revision);
			const page = snapshot.slides.find((s) => s.index === index);
			if (!page) fail("NOT_FOUND", `Slide #${index} not found in deck ${deck.id}`);
			if (!page.reviewPngRelativePath) return { dataUrl: null, fallbackTitle: page.title };
			const pngPath = await assertDeckSubpath(ctx, deck, page.reviewPngRelativePath);
			const st = fs.lstatSync(pngPath);
			const key = `${deck.id}:${pngPath}:${Math.trunc(st.mtimeMs)}:${st.size}`;
			const hit = cache.get(key);
			if (hit) {
				cache.delete(key);
				cache.set(key, hit);
				return { dataUrl: hit.dataUrl, fallbackTitle: page.title };
			}
			const buf = readRegularNoFollow(pngPath, MAX_INLINE_IMAGE_BYTES);
			const mime = detectRasterMagic(buf);
			if (!mime) return { dataUrl: null, fallbackTitle: page.title };
			const dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
			put(key, dataUrl);
			return { dataUrl, fallbackTitle: page.title };
		},
		clear() {
			cache.clear();
			totalBytes = 0;
		},
		size: () => ({ entries: cache.size, bytes: totalBytes }),
	};
}
