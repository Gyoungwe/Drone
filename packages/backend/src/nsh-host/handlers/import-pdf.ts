import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { type LiteratureRecord, type NshHostContext, NshHostError } from "../types";
import { publicPath } from "./workspace";

const MAX_BYTES = 256 * 1024 * 1024;
function checkBytes(total: number) {
	if (total > MAX_BYTES) throw new NshHostError("IMPORT_BYTES_LIMIT", "Import up to 256 MiB at a time");
}

function invalid(): never {
	throw new NshHostError("INVALID_PATH", "Select regular PDF files or folders");
}
async function scan(ctx: NshHostContext, paths: string[]) {
	let total = 0;
	const files = new Set<string>();
	const seen = new Set<string>();
	async function visit(raw: string, depth: number) {
		if (depth > 32 || seen.size > 10000 || !isAbsolute(raw) || (await lstat(raw)).isSymbolicLink()) invalid();
		const path = await publicPath(ctx, await realpath(raw));
		if (seen.has(path)) return;
		seen.add(path);
		const info = await lstat(path);
		if (info.isDirectory()) {
			for (const e of await readdir(path, { withFileTypes: true })) {
				if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
				if (e.isDirectory() || (e.isFile() && /\.pdf$/i.test(e.name)))
					await visit(join(path, e.name), depth + 1);
			}
		} else if (info.isFile() && info.nlink === 1 && /\.pdf$/i.test(path)) {
			if (files.size >= 256) throw new NshHostError("IMPORT_COUNT_LIMIT", "Import up to 256 PDFs at a time");
			total += info.size;
			checkBytes(total);
			files.add(path);
		} else invalid();
	}
	for (const path of paths) await visit(path, 0);
	if (!files.size) invalid();
	return files;
}
async function readPdf(path: string, consumed: number) {
	const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await f.stat();
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024) invalid();
		checkBytes(consumed + stat.size);
		const data = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < data.length) {
			const { bytesRead } = await f.read(data, offset, data.length - offset);
			if (!bytesRead) invalid();
			offset += bytesRead;
		}
		if (data.toString("ascii", 0, 5) !== "%PDF-") invalid();
		return data;
	} finally {
		await f.close();
	}
}

export async function previewPage(ctx: NshHostContext, record: LiteratureRecord, number: unknown) {
	if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) invalid();
	const path = record.previewPath;
	if (record.previewKind !== "pdf" || !isAbsolute(path) || (await realpath(path)) !== path) invalid();
	const data = await readPdf(await publicPath(ctx, path), 0);
	if (createHash("sha256").update(data).digest("hex") !== record.id) invalid();
	const pdf = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const task = pdf.getDocument({ data: new Uint8Array(data), verbosity: 0, useSystemFonts: false });
	try {
		const doc = await task.promise;
		if (number > doc.numPages) invalid();
		const page = await doc.getPage(number);
		const size = page.getViewport({ scale: 1 });
		const viewport = page.getViewport({ scale: 2000 / Math.max(size.width, size.height) });
		const factory = doc.canvasFactory as {
			create(width: number, height: number): { canvas: { toDataURL(type: string, quality: number): string } };
		};
		const { canvas } = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
		await page.render({ canvas, viewport }).promise;
		const image = canvas.toDataURL("image/jpeg", 0.9);
		const spans = (await page.getTextContent()).items.flatMap((item) => {
			if (!("str" in item) || !item.str.trim()) return [];
			const matrix = pdf.Util.transform(viewport.transform, item.transform);
			const height = Math.hypot(matrix[2], matrix[3]);
			const left = (100 * matrix[4]) / viewport.width;
			const top = (100 * (matrix[5] - height * 0.85)) / viewport.height;
			const text = item.str.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
			const width = item.width / size.width;
			return [
				`<span data-width="${width}" style="left:${left}%;top:${top}%;font-size:${(100 * height) / viewport.width}vw">${text}</span>`,
			];
		});
		const html = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>
body{position:relative;margin:0;overflow-x:hidden}img{width:100%;display:block;user-select:none;-webkit-user-select:none}
span{position:absolute;color:transparent;white-space:pre;line-height:1;transform-origin:left top}span::selection{background:#a9caff80}
</style><img src="${image}">${spans.join("")}
<script>
function align(){
const width=document.body.clientWidth;
const spans=Array.from(document.querySelectorAll("span"));
const scales=spans.map(span=>width*Number(span.dataset.width)/span.offsetWidth);
spans.forEach((span,index)=>{if(Number.isFinite(scales[index])&&scales[index]>0)span.style.transform="scaleX("+scales[index]+")"});
}
window.onresize=align;align();
document.onmouseup=()=>{const text=String(getSelection()).trim();if(text)window.nsh.postMessage(text.slice(0,4000))}
</script>`;
		if (Buffer.byteLength(html) > 5000000) invalid();
		return { html, pages: doc.numPages };
	} finally {
		await task.destroy();
	}
}

async function parse(path: string, data: Buffer, id: string): Promise<LiteratureRecord> {
	const pdf = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const task = pdf.getDocument({ data: new Uint8Array(data), verbosity: 0, useSystemFonts: false });
	try {
		const doc = await task.promise;
		const { info } = await doc.getMetadata();
		const { Title, Author, CreationDate, Subject, Custom } = info as Record<string, unknown>;
		const page = await doc.getPage(1);
		const text = (await page.getTextContent()).items.flatMap((i) => ("str" in i ? [i.str] : [])).join(" ");
		const doi =
			`${[Subject, ...Object.values(Custom ?? {})].filter((s) => typeof s === "string").join(" ")} ${text}`
				.match(/\b10\.\d{4,9}\/[-._;()/:a-z0-9]+/i)?.[0]
				?.replace(/[.,;]+$/, "") ?? "";
		return {
			id,
			title:
				typeof Title === "string" && Title.trim()
					? Title.trim().slice(0, 512)
					: basename(path, extname(path)),
			authors: typeof Author === "string" ? Author.slice(0, 512) : "",
			journal: "",
			year: Number(String(CreationDate).match(/\d{4}/)?.[0] ?? 0),
			doi,
			verification: "pending",
			abstractZh: "",
			abstractEn: "",
			previewKind: "pdf",
			previewPath: path,
		};
	} finally {
		await task.destroy();
	}
}
export async function importPdfs(
	ctx: NshHostContext,
	raw: unknown,
	lookup: (doi: string) => Promise<LiteratureRecord[]>,
) {
	const { paths, category } = (raw ?? {}) as { paths?: unknown; category?: unknown };
	if (
		!Array.isArray(paths) ||
		!paths.every((p) => typeof p === "string") ||
		(category !== undefined && typeof category !== "string")
	)
		invalid();
	if (category && category.length > 128)
		throw new NshHostError("IMPORT_CATEGORY_LIMIT", "Use up to 128 characters for the category");
	let consumed = 0;
	const entries = new Map<string, LiteratureRecord>();
	for (const path of await scan(ctx, paths)) {
		const data = await readPdf(path, consumed);
		consumed += data.length;
		const id = createHash("sha256").update(data).digest("hex");
		if (entries.has(id)) continue;
		const entry = await parse(path, data, id);
		if (category) entry.category = category;
		if (entry.doi) {
			const hits = await lookup(entry.doi).catch(() => []);
			const exact = hits.find((h) => h.doi.toLowerCase() === entry.doi.toLowerCase());
			if (exact) {
				const conflict =
					entry.title !== basename(path, extname(path)) &&
					entry.title.toLowerCase() !== exact.title.toLowerCase();
				if (!conflict) Object.assign(entry, exact, { id, previewKind: "pdf", previewPath: path });
				entry.verification = conflict ? "conflict" : "verified";
			}
		}
		entries.set(id, entry);
	}
	return [...entries.values()];
}
