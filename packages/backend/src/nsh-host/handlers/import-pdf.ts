import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { type LiteratureRecord, type NshHostContext, NshHostError } from "../types";
import {
	MAX_PDF_FILE_BYTES,
	mapFsError,
	openPdfDocument,
	readPdfBytes,
	storeManagedPdf,
} from "./literature-pdf";
import {
	cleanLiteratureAbstract,
	cleanLiteratureRecord,
	cleanLiteratureTitle,
} from "./literature-text-clean";
import { publicPath, resolveCanonicalPath } from "./workspace";

const MAX_BATCH_BYTES = 256 * 1024 * 1024;
const LOOKUP_TIMEOUT_MS = 5_000;

function checkBatchBytes(total: number): void {
	if (total > MAX_BATCH_BYTES) throw new NshHostError("IMPORT_BYTES_LIMIT", "Import up to 256 MiB at a time");
}

function invalid(): never {
	throw new NshHostError("INVALID_PATH", "Select regular PDF files or folders");
}

const PROTECTED_POSIX_ROOTS = [
	"/etc",
	"/private/etc",
	"/proc",
	"/sys",
	"/dev",
	"/bin",
	"/sbin",
	"/usr/bin",
	"/usr/sbin",
	"/System",
	"/Library",
	"/private/var/db",
	"/private/var/root",
] as const;
const PROTECTED_WIN_RE = /^[a-z]:\/(?:windows|program files(?: \(x86\))?|programdata)(?:\/|$)/i;

export function assertNotProtectedSystemPath(targetPath: string): void {
	if (targetPath.startsWith("\\\\?\\") || targetPath.startsWith("\\\\.\\")) {
		throw new NshHostError("PRIVATE_PATH", "System paths are not allowed");
	}
	const posix = targetPath.replaceAll("\\", "/");
	if (PROTECTED_WIN_RE.test(posix)) {
		throw new NshHostError("PRIVATE_PATH", "System paths are not allowed");
	}
	const folded = process.platform === "darwin" || process.platform === "win32" ? posix.toLowerCase() : posix;
	for (const root of PROTECTED_POSIX_ROOTS) {
		const normRoot =
			process.platform === "darwin" || process.platform === "win32" ? root.toLowerCase() : root;
		if (folded === normRoot || folded.startsWith(`${normRoot}/`)) {
			throw new NshHostError("PRIVATE_PATH", "System paths are not allowed");
		}
	}
}

export function expandHomePath(raw: string): string {
	const home = process.env.HOME || process.env.USERPROFILE || homedir();
	if (raw === "~") return home;
	if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(home, raw.slice(2));
	return raw;
}

async function scan(ctx: NshHostContext, paths: string[]): Promise<Set<string>> {
	let total = 0;
	const files = new Set<string>();
	const seen = new Set<string>();
	async function visit(rawInput: string, depth: number): Promise<void> {
		const trimmed = rawInput.trim();
		if (/^file:/i.test(trimmed)) invalid();
		const raw = expandHomePath(trimmed);
		if (depth > 32 || seen.size > 10000 || raw.includes("\0") || !isAbsolute(raw)) invalid();
		assertNotProtectedSystemPath(raw);
		const parent = dirname(raw);
		if (parent !== raw) {
			const canonicalParent = await resolveCanonicalPath(parent).catch(() => null);
			if (canonicalParent) {
				await publicPath(ctx, canonicalParent);
				assertNotProtectedSystemPath(canonicalParent);
			}
		}
		let rawStat: Awaited<ReturnType<typeof lstat>>;
		try {
			rawStat = await lstat(raw);
		} catch (err) {
			const canonicalMissing = await resolveCanonicalPath(raw).catch(() => null);
			if (canonicalMissing) {
				await publicPath(ctx, canonicalMissing);
				assertNotProtectedSystemPath(canonicalMissing);
			}
			mapFsError(err, "Unable to access selected path");
		}
		if (rawStat.isSymbolicLink()) invalid();
		const real = await realpath(raw).catch((err) => mapFsError(err, "Unable to resolve path"));
		assertNotProtectedSystemPath(real);
		const path = await publicPath(ctx, real);
		if (seen.has(path)) return;
		seen.add(path);
		const info = await lstat(path).catch((err) => mapFsError(err, "Unable to stat path"));
		if (info.isDirectory()) {
			const entries = await readdir(path, { withFileTypes: true }).catch((err) =>
				mapFsError(err, "Unable to read directory"),
			);
			for (const entry of entries) {
				if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
				if (entry.isDirectory() || (entry.isFile() && /\.pdf$/i.test(entry.name))) {
					await visit(join(path, entry.name), depth + 1);
				}
			}
		} else if (info.isFile() && /\.pdf$/i.test(path)) {
			if (files.size >= 256) throw new NshHostError("IMPORT_COUNT_LIMIT", "Import up to 256 PDFs at a time");
			if (info.size > MAX_PDF_FILE_BYTES)
				throw new NshHostError("IMPORT_FILE_TOO_LARGE", "Single PDF exceeds 128 MiB limit");
			total += info.size;
			checkBatchBytes(total);
			files.add(path);
		} else {
			invalid();
		}
	}
	for (const p of paths) await visit(p, 0);
	if (!files.size) invalid();
	return files;
}

function fallbackRecord(sourcePath: string, managedPath: string, sha256: string): LiteratureRecord {
	return {
		id: sha256,
		sha256,
		title: basename(sourcePath, extname(sourcePath)),
		authors: "",
		journal: "",
		year: 0,
		doi: "",
		verification: "pending",
		abstractZh: "",
		abstractEn: "",
		previewKind: "pdf",
		previewPath: managedPath,
		managedPath,
		sourcePath,
	};
}

async function parsePdfMetadata(
	sourcePath: string,
	managedPath: string,
	data: Buffer,
	sha256: string,
): Promise<LiteratureRecord> {
	const base = fallbackRecord(sourcePath, managedPath, sha256);
	let task: Awaited<ReturnType<typeof openPdfDocument>>["task"] | null = null;
	try {
		({ task } = await openPdfDocument(data));
		const doc = await task.promise;
		const meta = await doc.getMetadata().catch(() => null);
		const info = (meta?.info && typeof meta.info === "object" ? meta.info : {}) as Record<string, unknown>;
		const custom =
			info.Custom && typeof info.Custom === "object"
				? Object.values(info.Custom as Record<string, unknown>)
				: [];
		const page = await doc.getPage(1);
		let text = "";
		try {
			text = (await page.getTextContent()).items.flatMap((i) => ("str" in i ? [i.str] : [])).join(" ");
		} finally {
			page.cleanup();
		}
		const doi =
			`${[info.Subject, ...custom].filter((s) => typeof s === "string").join(" ")} ${text}`
				.match(/\b10\.\d{4,9}\/[-._;()/:a-z0-9]+/i)?.[0]
				?.replace(/[.,;]+$/, "") ?? "";
		return {
			...base,
			title:
				typeof info.Title === "string" && info.Title.trim()
					? cleanLiteratureTitle(info.Title).slice(0, 512) || base.title
					: base.title,
			authors: typeof info.Author === "string" ? info.Author.slice(0, 512) : "",
			year: Number(String(info.CreationDate ?? "").match(/\d{4}/)?.[0] ?? 0),
			doi,
			pageCount: doc.numPages,
		};
	} catch {
		return base;
	} finally {
		if (task) await task.destroy().catch(() => undefined);
	}
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise.catch(() => fallback),
			new Promise<T>((resolve) => {
				timer = setTimeout(() => resolve(fallback), ms);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export function applyVerificationHit(
	entry: LiteratureRecord,
	rawExact: LiteratureRecord,
	fileStem: string,
): LiteratureRecord {
	const exact = cleanLiteratureRecord(rawExact);
	const conflict =
		entry.title !== fileStem &&
		entry.title.trim().length > 0 &&
		entry.title.toLowerCase() !== exact.title.toLowerCase();
	if (conflict) {
		return {
			...entry,
			verification: "conflict",
			suggestedMetadata: {
				title: cleanLiteratureTitle(exact.title),
				authors: exact.authors,
				journal: exact.journal,
				year: exact.year,
				doi: exact.doi,
				abstractEn: cleanLiteratureAbstract(exact.abstractEn),
				abstractZh: cleanLiteratureAbstract(exact.abstractZh),
			},
		};
	}
	return {
		...entry,
		title: exact.title || entry.title,
		authors: exact.authors || entry.authors,
		journal: exact.journal || entry.journal,
		year: exact.year || entry.year,
		doi: exact.doi || entry.doi,
		abstractEn: exact.abstractEn || entry.abstractEn,
		abstractZh: exact.abstractZh || entry.abstractZh,
		verification: "verified",
		suggestedMetadata: undefined,
	};
}

export async function importPdfs(
	ctx: NshHostContext,
	raw: unknown,
	lookup: (doi: string) => Promise<LiteratureRecord[]>,
): Promise<LiteratureRecord[]> {
	const { paths, category } = (raw ?? {}) as { paths?: unknown; category?: unknown };
	if (
		!Array.isArray(paths) ||
		!paths.every((p) => typeof p === "string") ||
		(category !== undefined && typeof category !== "string")
	) {
		invalid();
	}
	if (category && category.length > 128) {
		throw new NshHostError("IMPORT_CATEGORY_LIMIT", "Use up to 128 characters for the category");
	}
	let consumed = 0;
	const entries = new Map<string, LiteratureRecord>();
	for (const sourcePath of await scan(ctx, paths)) {
		const data = await readPdfBytes(sourcePath, MAX_PDF_FILE_BYTES);
		consumed += data.length;
		checkBatchBytes(consumed);
		const sha256 = createHash("sha256").update(data).digest("hex");
		if (entries.has(sha256)) continue;
		const managedPath = await storeManagedPdf(ctx, sha256, data);
		let entry = await parsePdfMetadata(sourcePath, managedPath, data, sha256);
		if (category) entry.category = category;
		if (entry.doi) {
			const hits = await withTimeout(lookup(entry.doi), LOOKUP_TIMEOUT_MS, []);
			const exact = hits.find((h) => h.doi.toLowerCase() === entry.doi.toLowerCase());
			if (exact) entry = applyVerificationHit(entry, exact, basename(sourcePath, extname(sourcePath)));
		}
		entries.set(sha256, entry);
	}
	return [...entries.values()];
}

export { previewPage } from "./literature-pdf";
