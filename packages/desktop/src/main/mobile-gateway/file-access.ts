import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, isAbsolute, relative, sep } from "node:path";
import { resolveResourcePath } from "../file-preview";
import { getHtmlPreviewRoot } from "../html-preview-protocol";

const FILE_MIME: Record<string, string> = {
	".pdf": "application/pdf",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".tsv": "text/tab-separated-values; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
};

export class MobileFileAccessError extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.name = "MobileFileAccessError";
		this.status = status;
	}
}

function isInsideRoot(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const HTML_PREVIEW_TOKEN_RE = /^[0-9a-f]{32}$/;

/** 校验 /mobile/html-preview/:token/* 的签发根目录与目标文件均经 realpath 强限制在已登记且已信任的课题目录内。 */
export async function resolveAuthorizedHtmlPreview(
	token: string,
	rawFilePart: string,
	getAllowedRoots: () => Promise<string[]>,
): Promise<string> {
	if (!HTML_PREVIEW_TOKEN_RE.test(token) || !rawFilePart) {
		throw new MobileFileAccessError(400, "Invalid preview path");
	}
	const root = getHtmlPreviewRoot(token);
	if (!root) throw new MobileFileAccessError(404, "Preview expired");
	let decoded: string;
	try {
		decoded = decodeURIComponent(rawFilePart).replace(/^\/+/, "");
	} catch {
		throw new MobileFileAccessError(400, "Invalid preview path");
	}
	if (!decoded || isAbsolute(decoded)) throw new MobileFileAccessError(403, "Invalid preview file path");
	const realRoot = await realpath(root).catch(() => null);
	if (!realRoot) throw new MobileFileAccessError(404, "Preview directory unavailable");
	const realTarget = await resolveAuthorizedMobileFile(decoded, realRoot, getAllowedRoots);
	if (!isInsideRoot(realRoot, realTarget) || realTarget === realRoot) {
		throw new MobileFileAccessError(403, "Preview file is outside preview root");
	}
	return realTarget;
}

/** 校验目标文件经 realpath 解析后严格位于已登记且已信任的课题目录内，越界一律 403。 */
export async function resolveAuthorizedMobileFile(
	target: string,
	cwd: string | undefined,
	getAllowedRoots: () => Promise<string[]>,
): Promise<string> {
	if (!target) throw new MobileFileAccessError(400, "Missing file path");
	let candidate: string;
	try {
		candidate = resolveResourcePath(target, cwd);
	} catch {
		throw new MobileFileAccessError(400, "Invalid file path");
	}
	let realTarget: string;
	try {
		realTarget = await realpath(candidate);
	} catch {
		throw new MobileFileAccessError(403, "File is outside authorized project roots");
	}
	const rawRoots = await getAllowedRoots();
	const realRoots: string[] = [];
	for (const root of rawRoots) {
		try {
			realRoots.push(await realpath(root));
		} catch {
			// Skip missing roots
		}
	}
	if (!realRoots.some((root) => isInsideRoot(root, realTarget))) {
		throw new MobileFileAccessError(403, "File is outside authorized project roots");
	}
	return realTarget;
}

function parseByteRange(header: string, size: number): { start: number; end: number } | null {
	const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
	if (!match) return null;
	const [, rawStart, rawEnd] = match;
	if (!rawStart && !rawEnd) return null;
	if (!rawStart && rawEnd) {
		const suffix = Number.parseInt(rawEnd, 10);
		if (!Number.isFinite(suffix) || suffix <= 0) return null;
		const start = Math.max(0, size - suffix);
		return { start, end: size - 1 };
	}
	const start = Number.parseInt(rawStart ?? "0", 10);
	const end = rawEnd ? Math.min(size - 1, Number.parseInt(rawEnd, 10)) : size - 1;
	if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
		return null;
	}
	return { start, end };
}

/** 处理 GET /mobile/files?path=...&cwd=...，支持 Range 流式分片（200 / 206）与强路径隔离（403）。 */
export async function serveMobileFileRequest(
	req: IncomingMessage,
	res: ServerResponse,
	url: URL,
	getAllowedRoots: () => Promise<string[]>,
): Promise<void> {
	const target = url.searchParams.get("path") ?? "";
	const cwd = url.searchParams.get("cwd") ?? undefined;
	let realPath: string;
	try {
		realPath = await resolveAuthorizedMobileFile(target, cwd, getAllowedRoots);
	} catch (error) {
		const status = error instanceof MobileFileAccessError ? error.status : 403;
		res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
		res.end(JSON.stringify({ error: error instanceof Error ? error.message : "Forbidden" }));
		return;
	}
	const info = await stat(realPath).catch(() => null);
	if (!info?.isFile()) {
		res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
		res.end(JSON.stringify({ error: "Not found" }));
		return;
	}
	const contentType = FILE_MIME[extname(realPath).toLowerCase()] ?? "application/octet-stream";
	const rangeHeader = req.headers.range;
	if (typeof rangeHeader === "string" && info.size > 0) {
		const range = parseByteRange(rangeHeader, info.size);
		if (!range) {
			res.writeHead(416, { "content-range": `bytes */${info.size}` });
			res.end();
			return;
		}
		res.writeHead(206, {
			"content-type": contentType,
			"accept-ranges": "bytes",
			"content-range": `bytes ${range.start}-${range.end}/${info.size}`,
			"content-length": String(range.end - range.start + 1),
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		});
		createReadStream(realPath, { start: range.start, end: range.end }).pipe(res);
		return;
	}
	res.writeHead(200, {
		"content-type": contentType,
		"accept-ranges": "bytes",
		"content-length": String(info.size),
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
	createReadStream(realPath).pipe(res);
}
