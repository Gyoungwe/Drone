import * as fs from "node:fs";
import { dirname, resolve } from "node:path";
import type { SlideDeckRecord } from "@gyoungwe/drone-contracts/nsh-protocol";
import { type NshHostContext, NshHostError } from "../types";
import { assertNoSymlinkAncestors } from "./settings-guards";
import { assertPathWithinRoots, publicPath } from "./workspace";
import { detectRasterMagic } from "./workspace-image-thumbnail";

export const MAX_SVG_BYTES = 4 * 1024 * 1024;
export const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_SLIDE_INLINE_TOTAL_BYTES = 8 * 1024 * 1024;

const MAX_TITLE_SCAN_BYTES = 64 * 1024;
const MAX_TAG_LEN = 16 * 1024;
const SAFE_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/iu;
const SCHEME_OR_ABS_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|\\)/iu;

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

export function readRegularNoFollow(filePath: string, maxBytes: number): Buffer {
	const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) fail("INVALID_PATH", "Expected regular non-symlink file");
	if (st.size > maxBytes) fail("FILE_TOO_LARGE", `File exceeds ${maxBytes} byte limit`);
	const fd = fs.openSync(filePath, SAFE_READ_FLAGS);
	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isFile() || fst.size > maxBytes) fail("FILE_TOO_LARGE", "File invalid or too large");
		return fs.readFileSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function decodeXmlEntities(raw: string): string {
	return raw.replaceAll(/&#x([0-9a-f]+);|&#(\d+);|&(amp|lt|gt|quot|apos|colon);/giu, (m, hex, dec, named) => {
		if (hex) return String.fromCodePoint(Number.parseInt(hex, 16) & 0x10ffff);
		if (dec) return String.fromCodePoint(Number.parseInt(dec, 10) & 0x10ffff);
		const map: Record<string, string> = {
			amp: "&",
			lt: "<",
			gt: ">",
			quot: '"',
			apos: "'",
			colon: ":",
		};
		return map[String(named ?? "").toLowerCase()] ?? m;
	});
}

function stripTagsLinear(raw: string): string {
	let out = "";
	let inTag = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (ch === "<") inTag = true;
		else if (ch === ">") {
			inTag = false;
			out += " ";
		} else if (!inTag) out += ch;
	}
	return out.replaceAll(/\s+/gu, " ").trim();
}

function findTagTextLinear(slice: string, tagName: string): string | null {
	const lower = slice.toLowerCase();
	const openPrefix = `<${tagName}`;
	const closeTag = `</${tagName}>`;
	let pos = 0;
	while (pos < lower.length) {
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
		const text = stripTagsLinear(slice.slice(gt + 1, end));
		if (text) return decodeXmlEntities(text).slice(0, 80);
		pos = end + closeTag.length;
	}
	return null;
}

export function extractSvgTitle(svgText: string, fallback: string): string {
	const head = svgText.length > MAX_TITLE_SCAN_BYTES ? svgText.slice(0, MAX_TITLE_SCAN_BYTES) : svgText;
	return findTagTextLinear(head, "title") ?? findTagTextLinear(head, "text") ?? fallback;
}

function assertSafeStyleUrls(styleText: string): void {
	const decoded = decodeXmlEntities(styleText);
	const lower = decoded.toLowerCase();
	if (lower.includes("@import")) fail("INVALID_PATH", "Blocked @import in SVG style");
	let pos = 0;
	while (pos < lower.length) {
		const idx = lower.indexOf("url(", pos);
		if (idx < 0) break;
		const close = decoded.indexOf(")", idx + 4);
		const inner = (close < 0 ? decoded.slice(idx + 4) : decoded.slice(idx + 4, close))
			.trim()
			.replaceAll(/^["']|["']$/gu, "")
			.trim();
		if (inner && !inner.startsWith("#") && !SAFE_DATA_IMAGE_RE.test(inner)) {
			fail("INVALID_PATH", `Blocked external url() in SVG style: ${inner.slice(0, 64)}`);
		}
		pos = close < 0 ? lower.length : close + 1;
	}
}

interface ParsedAttr {
	readonly name: string;
	readonly value: string;
	readonly valStart: number;
	readonly valEnd: number;
	readonly quote: string;
}

function parseTagAttrsLinear(tag: string, nameEnd: number): ParsedAttr[] {
	const attrs: ParsedAttr[] = [];
	const limit = tag.endsWith("/>") ? tag.length - 2 : tag.length - 1;
	let i = nameEnd;
	while (i < limit) {
		while (i < limit && /\s/u.test(tag[i] ?? "")) i++;
		const keyStart = i;
		while (i < limit && !/[\s=/>]/u.test(tag[i] ?? "")) i++;
		const name = tag.slice(keyStart, i).toLowerCase();
		if (!name) {
			i++;
			continue;
		}
		while (i < limit && /\s/u.test(tag[i] ?? "")) i++;
		if (tag[i] !== "=") continue;
		i++;
		while (i < limit && /\s/u.test(tag[i] ?? "")) i++;
		if (i >= limit) break;
		const q = tag[i];
		if (q === '"' || q === "'") {
			const valStart = i + 1;
			const close = tag.indexOf(q, valStart);
			if (close < 0 || close >= limit) break;
			attrs.push({ name, value: tag.slice(valStart, close), valStart, valEnd: close, quote: q });
			i = close + 1;
		} else {
			const valStart = i;
			while (i < limit && !/[\s/>]/u.test(tag[i] ?? "")) i++;
			attrs.push({ name, value: tag.slice(valStart, i), valStart, valEnd: i, quote: "" });
		}
	}
	return attrs;
}

async function rewriteTagAttrs(
	ctx: NshHostContext,
	tag: string,
	rawTagName: string,
	localName: string,
	nameEnd: number,
	svgDir: string,
	allowedRoots: readonly string[],
	budget: { totalInlined: number },
): Promise<string> {
	const attrs = parseTagAttrsLinear(tag, nameEnd);
	let rewritten = "";
	let tagPos = 0;
	for (const attr of attrs) {
		if (attr.name === "style") {
			assertSafeStyleUrls(attr.value);
			continue;
		}
		if (attr.name !== "href" && attr.name !== "xlink:href" && attr.name !== "src") continue;
		const decoded = decodeXmlEntities(attr.value).trim();
		if (SAFE_DATA_IMAGE_RE.test(decoded)) continue;
		if (localName !== "image") {
			if (decoded && !decoded.startsWith("#")) {
				fail("INVALID_PATH", `Blocked external ${attr.name} on <${rawTagName}>: ${decoded.slice(0, 64)}`);
			}
			continue;
		}
		if (!decoded || SCHEME_OR_ABS_RE.test(decoded) || decoded.includes("\0") || decoded.includes("\\")) {
			fail("INVALID_PATH", `Blocked external or absolute SVG image href: ${decoded.slice(0, 64)}`);
		}
		const target = resolve(svgDir, decoded);
		await assertNoSymlinkAncestors(target);
		const canonical = await assertPathWithinRoots(target, allowedRoots);
		await publicPath(ctx, canonical);
		const buf = readRegularNoFollow(canonical, MAX_INLINE_IMAGE_BYTES);
		const mime = detectRasterMagic(buf);
		if (!mime) fail("INVALID_FILE", `Unsupported raster image in SVG: ${decoded}`);
		budget.totalInlined += buf.byteLength;
		if (budget.totalInlined > MAX_SLIDE_INLINE_TOTAL_BYTES) {
			fail("FILE_TOO_LARGE", "Total inlined SVG images exceed 8 MiB limit");
		}
		const replacement = `data:${mime};base64,${buf.toString("base64")}`;
		rewritten += tag.slice(tagPos, attr.valStart) + (attr.quote ? replacement : `"${replacement}"`);
		tagPos = attr.valEnd;
	}
	return tagPos > 0 ? rewritten + tag.slice(tagPos) : tag;
}

export async function inlineSafeSvgImages(
	ctx: NshHostContext,
	deck: SlideDeckRecord,
	svgAbsPath: string,
	svgContent: string,
): Promise<string> {
	const allowedRoots =
		deck.bindingMode === "project-bound" ? [deck.deckDir, deck.workspaceCwd] : [deck.deckDir];
	const svgDir = dirname(svgAbsPath);
	const budget = { totalInlined: 0 };
	let out = "";
	let cursor = 0;

	while (cursor < svgContent.length) {
		const lt = svgContent.indexOf("<", cursor);
		if (lt < 0) return out + svgContent.slice(cursor);
		out += svgContent.slice(cursor, lt);
		if (svgContent.startsWith("<!--", lt)) {
			const end = svgContent.indexOf("-->", lt + 4);
			const next = end < 0 ? svgContent.length : end + 3;
			out += svgContent.slice(lt, next);
			cursor = next;
			continue;
		}
		const gt = svgContent.indexOf(">", lt + 1);
		if (gt < 0) return out + svgContent.slice(lt);
		if (gt - lt > MAX_TAG_LEN) {
			out += svgContent[lt];
			cursor = lt + 1;
			continue;
		}
		const tag = svgContent.slice(lt, gt + 1);
		cursor = gt + 1;
		let nameEnd = 1;
		while (nameEnd < tag.length - 1 && !/[\s/>]/u.test(tag[nameEnd] ?? "")) nameEnd++;
		const rawTagName = tag.slice(1, nameEnd).toLowerCase();
		const localName = rawTagName.includes(":") ? (rawTagName.split(":").at(-1) ?? rawTagName) : rawTagName;
		if (localName === "style") {
			const closeIdx = svgContent.toLowerCase().indexOf(`</${rawTagName}>`, cursor);
			assertSafeStyleUrls(svgContent.slice(cursor, closeIdx < 0 ? svgContent.length : closeIdx));
			out += tag;
			continue;
		}
		if (rawTagName.startsWith("/") || rawTagName.startsWith("!") || rawTagName.startsWith("?")) {
			out += tag;
			continue;
		}
		out += await rewriteTagAttrs(ctx, tag, rawTagName, localName, nameEnd, svgDir, allowedRoots, budget);
	}
	return out;
}
