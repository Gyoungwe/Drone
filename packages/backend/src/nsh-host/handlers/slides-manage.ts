import * as fs from "node:fs";
import { mkdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type * as proto from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../types";
import { assertNoSymlinkAncestors } from "./settings-guards";
import { MAX_SVG_BYTES, scanDeckArtifacts } from "./slides-deck-scanner";
import { assertUserEditGuards } from "./slides-history";
import { readRegularNoFollowStrict, writeVerifiedFile } from "./slides-history-store";
import { escapeXmlAttr, escapeXmlText } from "./slides-svg-xml";

const MAX_NOTE_BYTES = 256 * 1024;
const VALID_PAGE_ROLES = new Set(["cover", "toc", "section", "content", "ending"]);

interface SlideEntry {
	readonly id: string;
	readonly originId?: string;
	readonly svg: Buffer;
	readonly note: Buffer | null;
}

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

function makeBlankSlideSvg(aspectRatio: "16:9" | "4:3", title: string, pageRole?: string): string {
	const [w, h] = aspectRatio === "4:3" ? [1024, 768] : [1280, 720];
	let roleAttr = "";
	if (pageRole !== undefined) {
		if (!VALID_PAGE_ROLES.has(pageRole)) {
			fail("INVALID_ARGS", `Unsupported pageRole: ${String(pageRole).slice(0, 64)}`);
		}
		roleAttr = ` data-pptx-page-role="${escapeXmlAttr(pageRole)}"`;
	}
	const safeTitle = escapeXmlText(title || "New Slide");
	return [
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}"${roleAttr}>`,
		`  <rect id="el_r01" x="0" y="0" width="${w}" height="${h}" fill="#FFFFFF"/>`,
		`  <text id="el_t01" x="80" y="110" font-size="40" font-weight="bold" fill="#1E293B">${safeTitle}</text>`,
		"</svg>\n",
	].join("\n");
}

function buildOrderedSlideStem(index: number, baseStem: string): string {
	const stripped = baseStem
		.replace(/^slide_\d+_/iu, "")
		.replaceAll(/[^a-z0-9_-]+/giu, "_")
		.replaceAll(/^_+|_+$/gu, "");
	return `slide_${String(index).padStart(2, "0")}_${stripped || "page"}`;
}

function computeNextSlides(
	curList: readonly SlideEntry[],
	opts: {
		readonly aspectRatio: "16:9" | "4:3";
		readonly manifest: proto.SlideRevisionManifest;
		readonly action: proto.SlideManageOp;
		readonly actor: proto.SlideRevisionActor;
		readonly acknowledgeUserEditRev?: string;
		readonly summary?: string;
	},
): { nextList: SlideEntry[]; source: proto.SlideRevisionSource; summary: string } {
	const op = opts.action;
	let summary = opts.summary?.trim() ?? "";
	if (op.op === "reorder") {
		const byId = new Map(curList.map((s) => [s.id, s]));
		const ordered: SlideEntry[] = [];
		const seen = new Set<string>();
		for (const id of op.order) {
			const item = byId.get(id);
			if (!item || seen.has(id))
				fail("INVALID_ARGS", "reorder order must contain every existing slide id once");
			seen.add(id);
			ordered.push(item);
		}
		if (ordered.length !== curList.length) fail("INVALID_ARGS", "reorder order must include all slides");
		for (let i = 0; i < ordered.length; i++) {
			const moved = ordered[i];
			if (moved && curList[i]?.id !== moved.id) {
				assertUserEditGuards(opts.manifest, {
					actor: opts.actor,
					slideStem: moved.id,
					wholeSlide: true,
					acknowledgeUserEditRev: opts.acknowledgeUserEditRev,
				});
			}
		}
		return { nextList: ordered, source: "slide_reorder", summary: summary || "调整幻灯片页序" };
	}
	const nextList = [...curList];
	if (op.op === "duplicate") {
		const target = curList[op.slideIndex - 1];
		if (!target) fail("NOT_FOUND", `Slide #${op.slideIndex} not found`);
		nextList.splice(op.slideIndex, 0, { id: `${target.id}_copy`, svg: target.svg, note: target.note });
		summary ||= `复制第 ${op.slideIndex} 页`;
	} else if (op.op === "delete") {
		const target = curList[op.slideIndex - 1];
		if (!target) fail("NOT_FOUND", `Slide #${op.slideIndex} not found`);
		assertUserEditGuards(opts.manifest, {
			actor: opts.actor,
			slideStem: target.id,
			wholeSlide: true,
			acknowledgeUserEditRev: opts.acknowledgeUserEditRev,
		});
		nextList.splice(op.slideIndex - 1, 1);
		summary ||= `删除第 ${op.slideIndex} 页`;
	} else if (op.op === "insert_blank") {
		const insertIdx = Math.max(0, Math.min(curList.length, op.insertAfter ?? curList.length));
		const blankSvg = Buffer.from(
			makeBlankSlideSvg(opts.aspectRatio, op.title ?? "New Slide", op.pageRole),
			"utf8",
		);
		nextList.splice(insertIdx, 0, { id: "blank", svg: blankSvg, note: null });
		summary ||= `插入空白页（第 ${insertIdx + 1} 页）`;
	}
	return { nextList, source: "slide_manage", summary };
}

export async function applySlideManageOp(opts: {
	readonly deck: proto.SlideDeckRecord;
	readonly revision: number;
	readonly manifest: proto.SlideRevisionManifest;
	readonly action: proto.SlideManageOp;
	readonly actor: proto.SlideRevisionActor;
	readonly acknowledgeUserEditRev?: string;
	readonly summary?: string;
}): Promise<{
	readonly touchedSlides: readonly string[];
	readonly guardStemRemap: Readonly<Record<string, string>>;
	readonly source: proto.SlideRevisionSource;
	readonly summary: string;
}> {
	const snap = await scanDeckArtifacts(opts.deck, opts.revision, { preferSource: true });
	const svgDir = join(opts.deck.deckDir, "svg_output");
	const notesDir = join(opts.deck.deckDir, "notes");
	await assertNoSymlinkAncestors(svgDir);
	await mkdir(svgDir, { recursive: true, mode: 0o700 });
	const curList: SlideEntry[] = snap.slides.map((s) => ({
		id: s.id,
		originId: s.id,
		svg: readRegularNoFollowStrict(resolve(svgDir, `${s.id}.svg`), MAX_SVG_BYTES),
		note: fs.existsSync(resolve(notesDir, `${s.id}.md`))
			? readRegularNoFollowStrict(resolve(notesDir, `${s.id}.md`), MAX_NOTE_BYTES)
			: null,
	}));
	const { nextList, source, summary } = computeNextSlides(curList, {
		aspectRatio: opts.deck.aspectRatio,
		manifest: opts.manifest,
		action: opts.action,
		actor: opts.actor,
		acknowledgeUserEditRev: opts.acknowledgeUserEditRev,
		summary: opts.summary,
	});
	for (const item of curList) {
		await unlink(resolve(svgDir, `${item.id}.svg`)).catch(() => undefined);
		await unlink(resolve(notesDir, `${item.id}.md`)).catch(() => undefined);
	}
	const touchedSlides: string[] = [];
	const guardStemRemap: Record<string, string> = {};
	for (let i = 0; i < nextList.length; i++) {
		const item = nextList[i];
		if (!item) continue;
		const newStem = buildOrderedSlideStem(i + 1, item.id);
		touchedSlides.push(newStem);
		if (item.originId) guardStemRemap[item.originId] = newStem;
		await writeVerifiedFile(resolve(svgDir, `${newStem}.svg`), item.svg);
		if (item.note) {
			await mkdir(notesDir, { recursive: true, mode: 0o700 });
			await writeVerifiedFile(resolve(notesDir, `${newStem}.md`), item.note);
		}
	}
	return { touchedSlides, guardStemRemap, source, summary };
}
