import { createReadStream } from "node:fs";
import { lstat, open, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createGunzip, gunzipSync } from "node:zlib";
import {
	fileTypeOf,
	isLocalResourceTarget,
	type ResourcePreviewResult,
	resourceFormat,
	TEXT_PREVIEW_BYTES,
} from "@drone/shared";

const BINARY_PREVIEW_LIMIT = 16 * 1024 * 1024;
const VOLUME_GUNZIP_LIMIT = 64 * 1024 * 1024;
const COMPRESSED_READ_LIMIT = 2 * 1024 * 1024;
export function resolveResourcePath(target: string, cwd?: string): string {
	if (typeof target !== "string" || !isLocalResourceTarget(target))
		throw new Error("not a local file target");
	let raw = target;
	if (/^file:\/\//i.test(target)) raw = fileURLToPath(target);
	else if (!isAbsolute(target) && !/^[a-z]:[\\/]/i.test(target)) {
		try {
			raw = decodeURIComponent(target);
		} catch {
			raw = target;
		}
	}
	return isAbsolute(raw) ? resolve(raw) : resolve(cwd || process.cwd(), raw);
}
function isOutsideRoot(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function isEnoent(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

const MAX_SYMLINK_HOPS = 40;

async function assertPathInsideRoot(root: string, candidate: string, depth = 0): Promise<void> {
	if (depth > MAX_SYMLINK_HOPS) throw new Error("resource is outside the project root");
	let cursor = candidate;
	for (;;) {
		try {
			const info = await lstat(cursor);
			if (info.isSymbolicLink()) {
				const linkTarget = resolve(dirname(cursor), await readlink(cursor));
				try {
					const realTarget = await realpath(linkTarget);
					if (isOutsideRoot(root, realTarget)) throw new Error("resource is outside the project root");
					return;
				} catch (targetError) {
					if (!isEnoent(targetError)) throw targetError;
					await assertPathInsideRoot(root, linkTarget, depth + 1);
					return;
				}
			}
			const realAncestor = await realpath(cursor);
			if (isOutsideRoot(root, realAncestor)) throw new Error("resource is outside the project root");
			return;
		} catch (error) {
			if (!isEnoent(error)) throw error;
			const parent = dirname(cursor);
			if (parent === cursor) throw new Error("resource is outside the project root");
			cursor = parent;
		}
	}
}

function missingTextPreview(path: string): ResourcePreviewResult {
	const name = basename(path);
	return {
		path,
		name,
		size: 0,
		previewKind: fileTypeOf(name).previewKind,
		kind: "text",
		mimeType: "text/plain",
		text: "",
		encoding: "UTF-8",
		truncated: false,
	};
}

export async function resolveConfinedResourcePath(target: string, cwd?: string): Promise<string> {
	if (!cwd) throw new Error("a project root is required for confined resource access");
	const candidate = resolveResourcePath(target, cwd);
	const [root, resolved] = await Promise.all([realpath(cwd), realpath(candidate)]);
	if (isOutsideRoot(root, resolved)) {
		throw new Error("resource is outside the project root");
	}
	return resolved;
}
async function readPrefix(path: string, limit: number): Promise<Buffer> {
	const file = await open(path, "r");
	try {
		const buffer = Buffer.alloc(limit);
		const { bytesRead } = await file.read(buffer, 0, limit, 0);
		return buffer.subarray(0, bytesRead);
	} finally {
		await file.close();
	}
}
/** Bounded streaming decompression; never extracts to disk or scans the full compressed file. */
async function gzipPrefix(path: string, size: number): Promise<{ bytes: Buffer; truncated: boolean }> {
	return new Promise((resolveResult, reject) => {
		const input = createReadStream(path, { end: COMPRESSED_READ_LIMIT - 1, highWaterMark: 32 * 1024 });
		const unzip = createGunzip({ chunkSize: 16 * 1024 });
		const chunks: Buffer[] = [];
		let length = 0,
			settled = false;
		const finish = (error?: Error, clipped = false) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			const deliver = () => {
				if (error) reject(error);
				else
					resolveResult({
						bytes: Buffer.concat(chunks, length),
						truncated: clipped || size > COMPRESSED_READ_LIMIT,
					});
			};
			if (input.closed) deliver();
			else input.once("close", deliver);
			input.destroy();
			unzip.destroy();
		};
		const timer = setTimeout(
			() => finish(new Error("Compressed preview exceeded its time limit; use an external data viewer.")),
			3000,
		);
		input.on("error", (e) => finish(e));
		unzip.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "Z_BUF_ERROR" && size > COMPRESSED_READ_LIMIT) finish(undefined, true);
			else
				finish(
					new Error("Cannot decode this gzip prefix; the file may be invalid, encrypted or incomplete."),
				);
		});
		unzip.on("data", (chunk: Buffer) => {
			const take = Math.min(TEXT_PREVIEW_BYTES - length, chunk.length);
			chunks.push(chunk.subarray(0, take));
			length += take;
			if (length >= TEXT_PREVIEW_BYTES) finish(undefined, true);
		});
		unzip.on("end", () => finish());
		input.pipe(unzip);
	});
}
function decodeText(bytes: Buffer): { text: string; encoding: string } {
	if (bytes[0] === 0xff && bytes[1] === 0xfe)
		return { text: new TextDecoder("utf-16le").decode(bytes), encoding: "UTF-16LE" };
	if (bytes[0] === 0xfe && bytes[1] === 0xff)
		return { text: new TextDecoder("utf-16be").decode(bytes), encoding: "UTF-16BE" };
	return { text: new TextDecoder("utf-8").decode(bytes), encoding: "UTF-8" };
}
async function resolvePreviewTarget(
	target: string,
	cwd: string | undefined,
	confineToCwd: boolean,
	allowMissing: boolean,
): Promise<{ path: string } | { missing: ResourcePreviewResult }> {
	if (!confineToCwd) return { path: resolveResourcePath(target, cwd) };
	if (!allowMissing) return { path: await resolveConfinedResourcePath(target, cwd) };
	if (!cwd) throw new Error("a project root is required for confined resource access");
	const candidate = resolveResourcePath(target, cwd);
	const root = await realpath(cwd);
	if (isOutsideRoot(resolve(cwd), candidate) && isOutsideRoot(root, candidate)) {
		throw new Error("resource is outside the project root");
	}
	try {
		const path = await realpath(candidate);
		if (isOutsideRoot(root, path)) throw new Error("resource is outside the project root");
		return { path };
	} catch (error) {
		if (!isEnoent(error)) throw error;
		await assertPathInsideRoot(root, candidate);
		return { missing: missingTextPreview(candidate) };
	}
}

export async function previewLocalFile(
	target: string,
	cwd?: string,
	confineToCwd = false,
	allowMissing = false,
): Promise<ResourcePreviewResult> {
	const resolved = await resolvePreviewTarget(target, cwd, confineToCwd, allowMissing);
	if ("missing" in resolved) return resolved.missing;
	const { path } = resolved;
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(path);
	} catch (error) {
		if (allowMissing && isEnoent(error)) return missingTextPreview(path);
		throw error;
	}
	if (!info.isFile()) throw new Error("resource is not a file");
	const name = basename(path),
		ext = extname(path).toLowerCase(),
		format = resourceFormat(name),
		type = fileTypeOf(name),
		base = { path, name, size: info.size, previewKind: type.previewKind };
	const isImage = type.previewKind === "image" || type.previewKind === "svg";
	const mimeType = isImage || type.previewKind === "pdf" ? type.mime : "text/plain";
	// P4 体数据：.nii.gz 先解压（压缩前 ≤16 MiB，解压后 ≤64 MiB），渲染层解析
	if (type.previewKind === "volume" && type.gzip) {
		if (info.size > BINARY_PREVIEW_LIMIT)
			return { ...base, kind: "binary", mimeType: type.mime, truncated: true };
		try {
			const raw = gunzipSync(await readPrefix(path, info.size), { maxOutputLength: VOLUME_GUNZIP_LIMIT });
			return {
				...base,
				kind: "binary",
				mimeType: type.mime,
				data: raw.toString("base64"),
				compression: "gzip",
			};
		} catch {
			return { ...base, kind: "binary", mimeType: type.mime, truncated: true, compression: "gzip" };
		}
	}
	if (ext === ".gz" && format.supported) {
		const decoded = await gzipPrefix(path, info.size);
		const content = decodeText(decoded.bytes);
		if (content.text.includes("\u0000"))
			return { ...base, kind: "binary", mimeType: "application/octet-stream", compression: "gzip" };
		return {
			...base,
			kind: "text",
			mimeType: "text/plain",
			...content,
			compression: "gzip",
			truncated: decoded.truncated,
		};
	}
	if (format.supported || ext === ".svg" || (type.text && type.previewKind !== "binary")) {
		const bytes = await readPrefix(path, Math.min(TEXT_PREVIEW_BYTES, info.size)),
			decoded = decodeText(bytes);
		if (decoded.text.includes("\u0000"))
			return { ...base, kind: "binary", mimeType: "application/octet-stream" };
		return {
			...base,
			mimeType,
			kind: ext === ".svg" ? "image" : "text",
			...decoded,
			...(ext === ".svg" ? { data: bytes.toString("base64") } : {}),
			truncated: info.size > bytes.length,
		};
	}
	if (isImage || ext === ".pdf") {
		const kind = ext === ".pdf" ? "pdf" : "image";
		if (info.size > BINARY_PREVIEW_LIMIT) return { ...base, mimeType, kind, truncated: true };
		const bytes = await readPrefix(path, Math.min(BINARY_PREVIEW_LIMIT, info.size));
		return { ...base, mimeType, kind, data: bytes.toString("base64"), truncated: info.size > bytes.length };
	}
	// 音视频（P3）、npy 数组 / STL·OBJ 网格（P4）：16 MiB 内整读 base64，渲染层 <audio>/<video> 播放；超限只回元数据
	if (
		type.previewKind === "audio" ||
		type.previewKind === "video" ||
		type.previewKind === "array" ||
		type.previewKind === "mesh" ||
		type.previewKind === "tiff" ||
		type.previewKind === "volume"
	) {
		if (info.size > BINARY_PREVIEW_LIMIT)
			return { ...base, kind: "binary", mimeType: type.mime, truncated: true };
		const bytes = await readPrefix(path, info.size);
		return { ...base, kind: "binary", mimeType: type.mime, data: bytes.toString("base64") };
	}
	return { ...base, kind: "binary", mimeType: "application/octet-stream" };
}
