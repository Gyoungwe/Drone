import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { type ImageInput, SESSION_MEDIA_FILENAME_RE } from "@drone/shared";
import { droneDir } from "../storage/drone-dir";

/** 外置展示型大图侧车目录名（严格落在 `<agentDir>/drone/session-media/`，绝不写 `~/.pi/agent/sessions/`） */
export const SESSION_MEDIA_DIR_NAME = "session-media";

/** 超过该解码字节数的展示型工具输出图才落盘外置，小图保持内联 base64 */
export const SESSION_MEDIA_MIN_BYTES = 64 * 1024;

const MIME_TO_EXT: Readonly<Record<string, string>> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
};

export interface ImageDimensions {
	width: number;
	height: number;
}

/** 外置媒体侧车目录：`<agentDir>/drone/session-media` */
export function sessionMediaDir(agentDir: string): string {
	return join(droneDir(agentDir), SESSION_MEDIA_DIR_NAME);
}

/** 严格校验媒体文件名（64 位小写 SHA-256 + 允许扩展名，拒绝任何路径穿越字符） */
export function isValidSessionMediaId(id: string): boolean {
	return SESSION_MEDIA_FILENAME_RE.test(id);
}

function extensionForMime(mimeType: string): string | null {
	const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
	return MIME_TO_EXT[normalized] ?? null;
}

function parsePngDimensions(buf: Buffer): ImageDimensions | null {
	if (buf.length < 24) return null;
	if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) return null;
	const width = buf.readUInt32BE(16);
	const height = buf.readUInt32BE(20);
	return width > 0 && height > 0 ? { width, height } : null;
}

function parseGifDimensions(buf: Buffer): ImageDimensions | null {
	if (buf.length < 10) return null;
	const header = buf.toString("ascii", 0, 6);
	if (header !== "GIF87a" && header !== "GIF89a") return null;
	const width = buf.readUInt16LE(6);
	const height = buf.readUInt16LE(8);
	return width > 0 && height > 0 ? { width, height } : null;
}

function parseWebpDimensions(buf: Buffer): ImageDimensions | null {
	if (buf.length < 30) return null;
	if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") return null;
	const chunk = buf.toString("ascii", 12, 16);
	if (chunk === "VP8X") {
		const width = 1 + buf.readUIntLE(24, 3);
		const height = 1 + buf.readUIntLE(27, 3);
		return width > 0 && height > 0 ? { width, height } : null;
	}
	if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
		const bits = buf.readUInt32LE(21);
		const width = (bits & 0x3fff) + 1;
		const height = ((bits >> 14) & 0x3fff) + 1;
		return width > 0 && height > 0 ? { width, height } : null;
	}
	if (chunk === "VP8 " && buf.length >= 30) {
		const width = buf.readUInt16LE(26) & 0x3fff;
		const height = buf.readUInt16LE(28) & 0x3fff;
		return width > 0 && height > 0 ? { width, height } : null;
	}
	return null;
}

function parseJpegDimensions(buf: Buffer): ImageDimensions | null {
	if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
	let offset = 2;
	while (offset + 4 <= buf.length) {
		if (buf[offset] !== 0xff) {
			offset += 1;
			continue;
		}
		while (offset < buf.length && buf[offset] === 0xff) offset += 1;
		if (offset >= buf.length) break;
		const marker = buf[offset];
		if (marker === undefined) break;
		offset += 1;
		if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
			continue;
		}
		if (offset + 2 > buf.length) break;
		const segmentLength = buf.readUInt16BE(offset);
		if (segmentLength < 2 || offset + segmentLength > buf.length) break;
		const isSof =
			(marker >= 0xc0 && marker <= 0xc3) ||
			(marker >= 0xc5 && marker <= 0xc7) ||
			(marker >= 0xc9 && marker <= 0xcb) ||
			(marker >= 0xcd && marker <= 0xcf);
		if (isSof && segmentLength >= 7) {
			const height = buf.readUInt16BE(offset + 3);
			const width = buf.readUInt16BE(offset + 5);
			return width > 0 && height > 0 ? { width, height } : null;
		}
		offset += segmentLength;
	}
	return null;
}

/** 纯内存解析常见位图（PNG/GIF/WebP/JPEG）原始像素宽高，用于前端等宽高比占位防 CLS */
export function parseImageDimensions(buffer: Buffer, mimeType: string): ImageDimensions | null {
	const ext = extensionForMime(mimeType);
	if (ext === "png") return parsePngDimensions(buffer);
	if (ext === "gif") return parseGifDimensions(buffer);
	if (ext === "webp") return parseWebpDimensions(buffer);
	if (ext === "jpg") return parseJpegDimensions(buffer);
	return null;
}

function ensurePrivateDir(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dir, 0o700);
	} catch {
		// Windows 或无权限文件系统忽略 chmod
	}
}

function isInsideDir(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes("..");
}

function writeAtomicMediaFile(dir: string, fileName: string, buffer: Buffer): void {
	const target = resolve(dir, fileName);
	if (!isInsideDir(dir, target)) {
		throw new Error(`Invalid session media target: ${fileName}`);
	}
	try {
		const existing = lstatSync(target);
		if (existing.isSymbolicLink()) {
			throw new Error(`Refusing to follow symlink in session-media: ${fileName}`);
		}
		if (existing.isFile()) return;
		throw new Error(`Unexpected non-file entry in session-media: ${fileName}`);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") throw error;
	}
	const tempPath = join(dir, `.${fileName}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		writeFileSync(tempPath, buffer, { mode: 0o600, flag: "wx" });
		try {
			renameSync(tempPath, target);
		} catch (renameErr) {
			// 内容寻址 SHA-256 文件幂等：Windows NTFS 并发 rename 到正在读取的目标可能报 EPERM/EEXIST
			const existing = (() => {
				try {
					return lstatSync(target);
				} catch {
					return null;
				}
			})();
			if (existing && !existing.isSymbolicLink() && existing.isFile()) {
				rmSync(tempPath, { force: true });
				return;
			}
			throw renameErr;
		}
	} catch (error) {
		try {
			rmSync(tempPath, { force: true });
		} catch {
			// ignore cleanup failure
		}
		throw error;
	}
}

export interface ExternalizeDisplayImageOptions {
	agentDir: string;
	minBytes?: number;
}

/**
 * 将展示型工具输出大图落盘至 `<agentDir>/drone/session-media/<sha256>.<ext>`（SHA-256 去重 + 原子写入），
 * 返回轻量媒体引用（`data: ""` + `mediaId` + 可选宽高）。
 * 小于阈值或非白名单格式的图片原样返回；绝不用于用户附件或模型视觉输入。
 */
export function externalizeDisplayImage(
	image: ImageInput,
	options: ExternalizeDisplayImageOptions,
): ImageInput {
	if (image.mediaId && isValidSessionMediaId(image.mediaId)) return image;
	if (!image.data) return image;
	const ext = extensionForMime(image.mimeType);
	if (!ext) return image;
	const minBytes = options.minBytes ?? SESSION_MEDIA_MIN_BYTES;
	// base64 粗略下界：4 字符 ≈ 3 字节，明显小于阈值直接跳过解码
	if (Math.floor((image.data.length * 3) / 4) < minBytes) return image;
	const buffer = Buffer.from(image.data, "base64");
	if (buffer.length < minBytes) return image;
	const sha256 = createHash("sha256").update(buffer).digest("hex");
	const mediaId = `${sha256}.${ext}`;
	if (!isValidSessionMediaId(mediaId)) return image;
	const dir = sessionMediaDir(options.agentDir);
	ensurePrivateDir(dir);
	writeAtomicMediaFile(dir, mediaId, buffer);
	const dims = parseImageDimensions(buffer, image.mimeType);
	return {
		data: "",
		mimeType: image.mimeType,
		mediaId,
		...(dims ? { width: dims.width, height: dims.height } : {}),
	};
}

/** 安全解析媒体侧车绝对路径：严格白名单文件名 + 拒绝 symlink 与路径穿越 */
export function resolveSessionMediaPath(mediaId: string, agentDir: string): string | null {
	if (!isValidSessionMediaId(mediaId)) return null;
	const dir = sessionMediaDir(agentDir);
	const target = resolve(dir, mediaId);
	if (!isInsideDir(dir, target)) return null;
	try {
		const info = lstatSync(target);
		if (info.isSymbolicLink() || !info.isFile()) return null;
		const realDir = realpathSync(dir);
		const realTarget = realpathSync(target);
		if (!isInsideDir(realDir, realTarget)) return null;
		return realTarget;
	} catch {
		return null;
	}
}
