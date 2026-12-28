import { execFile } from "node:child_process";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
	type Stats,
} from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ImageInput } from "@drone/shared";
import { type NshHostContext, NshHostError } from "../types";
import {
	type CropExecFn,
	readSupportedRasterDimensions,
	transformRasterBuffer,
} from "./artifact-comment-image-meta";
import {
	assertAllowedAttachmentLocation,
	detectImageMime,
	isImageExtension,
	MAX_IMAGE_BYTES,
	MAX_IMAGE_COUNT,
	MAX_TOTAL_IMAGE_BYTES,
} from "./conversation-file-guards";
import { exceedsImagePixelLimit, readJpegExifOrientation } from "./image-exif";
import { publicPath, workspacePath } from "./workspace";

export {
	assertAllowedAttachmentLocation,
	detectImageMime,
	isImageExtension,
	MAX_IMAGE_BYTES,
	MAX_IMAGE_COUNT,
	MAX_TOTAL_IMAGE_BYTES,
};

const ATTACHMENT_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function readBoundedFd(fd: number, maxBytes: number, overflowMessage: string): Buffer {
	const chunks: Buffer[] = [];
	let total = 0;
	const buf = Buffer.allocUnsafe(64 * 1024);
	while (true) {
		const bytesRead = readSync(fd, buf, 0, buf.length, total);
		if (bytesRead <= 0) break;
		total += bytesRead;
		if (total > maxBytes) {
			throw new NshHostError("INVALID_ARGS", overflowMessage);
		}
		chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
	}
	return Buffer.concat(chunks, total);
}

function openVerifiedRegularFile(canonical: string, linfo: Stats, openFlags: number) {
	let fd: number;
	try {
		fd = openSync(canonical, openFlags);
	} catch {
		throw new NshHostError("ATTACHMENT_UNREADABLE", "Cannot open attachment safely");
	}
	try {
		const finfo = fstatSync(fd);
		if (!finfo.isFile()) {
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Attachment must be a regular file");
		}
		if (linfo.ino !== 0 && finfo.ino !== 0 && (finfo.ino !== linfo.ino || finfo.dev !== linfo.dev)) {
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Attachment changed during read");
		}
		if (realpathSync(canonical) !== canonical) {
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Attachment path must be canonical");
		}
		return { fd, finfo };
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

function readSingleAttachment(
	canonical: string,
	linfo: Stats,
	openFlags: number,
	currentCount: number,
	totalBytes: number,
): { rawBuf?: Buffer; mimeType?: ImageInput["mimeType"]; byteLength: number } {
	const { fd, finfo } = openVerifiedRegularFile(canonical, linfo, openFlags);
	try {
		const header = Buffer.alloc(16);
		const headerLen = readSync(fd, header, 0, header.length, 0);
		const mimeType = detectImageMime(header.subarray(0, headerLen));
		if (!mimeType) {
			if (isImageExtension(canonical)) {
				throw new NshHostError(
					"INVALID_ARGS",
					`图片文件「${basename(canonical)}」格式无效或与支持的 PNG/JPEG/WebP/GIF 魔数不匹配`,
				);
			}
			return { byteLength: 0 };
		}
		if (currentCount >= MAX_IMAGE_COUNT) {
			throw new NshHostError("INVALID_ARGS", `单次消息最多附加 ${MAX_IMAGE_COUNT} 张图片`);
		}
		if (finfo.size > MAX_IMAGE_BYTES) {
			throw new NshHostError("INVALID_ARGS", "单张图片大小不能超过 10 MiB");
		}
		const remainingTotal = MAX_TOTAL_IMAGE_BYTES - totalBytes;
		if (finfo.size > remainingTotal) {
			throw new NshHostError("INVALID_ARGS", "单次消息图片总大小不能超过 12 MiB");
		}
		const singleTighter = MAX_IMAGE_BYTES <= remainingTotal;
		const limit = singleTighter ? MAX_IMAGE_BYTES : remainingTotal;
		const msg = singleTighter ? "单张图片大小不能超过 10 MiB" : "单次消息图片总大小不能超过 12 MiB";
		const data = readBoundedFd(fd, limit, msg);
		if (exceedsImagePixelLimit(data, mimeType, { failClosed: false })) {
			throw new NshHostError("INVALID_ARGS", "图片分辨率超出最大像素上限（100MP）");
		}
		return { rawBuf: data, mimeType, byteLength: data.length };
	} finally {
		closeSync(fd);
	}
}

export interface AttachmentLoadOptions {
	readonly platform?: NodeJS.Platform;
	readonly runExec?: CropExecFn;
}

export async function loadValidatedImageAttachments(
	ctx: NshHostContext,
	paths: readonly string[],
	options?: AttachmentLoadOptions,
): Promise<{ images: ImageInput[]; nonImagePaths: string[] }> {
	const images: ImageInput[] = [];
	const nonImagePaths: string[] = [];
	let totalBytes = 0;

	for (const filePath of paths) {
		if (typeof filePath !== "string" || !filePath.trim() || /[\0\r\n]/.test(filePath)) {
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Invalid attachment path");
		}
		let linfo: Stats;
		try {
			linfo = lstatSync(filePath);
		} catch {
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Cannot read attachment");
		}
		if (linfo.isSymbolicLink() || !linfo.isFile()) {
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Attachment must be a regular non-symlink file");
		}
		const canonical = await realpath(filePath).catch(() => "");
		if (!canonical || canonical !== filePath) {
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Attachment path must be canonical");
		}
		await publicPath(ctx, canonical);
		assertAllowedAttachmentLocation(canonical);
		const read = readSingleAttachment(canonical, linfo, ATTACHMENT_OPEN_FLAGS, images.length, totalBytes);
		if (read.rawBuf && read.mimeType) {
			let finalBuf = read.rawBuf;
			if (read.mimeType === "image/jpeg") {
				const orientation = readJpegExifOrientation(read.rawBuf);
				if (orientation !== 1) {
					const srcDims = readSupportedRasterDimensions(read.rawBuf, "image/jpeg");
					if (srcDims) {
						const maxOut = Math.min(MAX_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES - totalBytes);
						const oriented = await transformRasterBuffer({
							buf: read.rawBuf,
							mime: "image/jpeg",
							srcDims,
							maxEdge: 0,
							outFmt: "jpeg",
							fullImage: true,
							maxOutputBytes: maxOut,
							platform: options?.platform,
							runExec: options?.runExec,
						});
						if (oriented) finalBuf = oriented.buf;
					}
				}
			}
			images.push({ data: finalBuf.toString("base64"), mimeType: read.mimeType });
			totalBytes += finalBuf.length;
		} else {
			nonImagePaths.push(canonical);
		}
	}
	return { images, nonImagePaths };
}

export function formatPromptWithAttachments(
	rawText: string,
	imageCount: number,
	nonImagePaths: readonly string[],
): string {
	const base = rawText.trim().length > 0 ? rawText : imageCount > 0 ? "请分析所附图片。" : rawText;
	if (!nonImagePaths.length) return base;
	const missing = nonImagePaths.filter((p) => !base.includes(p));
	if (!missing.length) return base;
	return `${base}${base ? "\n\n" : ""}[Attachments: ${missing.join(", ")}]`;
}

// The UI byte picker does not expose a path. Local research tools need the
// original path, and we must re-check it when a queued message is dispatched.
export async function pick(folder: boolean, cwd: string, project = false) {
	if (process.platform === "win32") return (await windowsPicker(folder, false))[0] ?? null;
	const mac = process.platform === "darwin";
	const prompt = folder
		? project
			? 'choose folder with prompt "选择项目工作目录"'
			: 'choose folder with prompt "请选择此会话原来的工作区"'
		: 'choose file with prompt "选择研究附件"';
	const args = mac
		? [
				"-e",
				`on run argv\nactivate\nreturn POSIX path of (${prompt} default location (POSIX file (item 1 of argv) as alias))\nend run`,
				cwd,
			]
		: ["--file-selection", `--filename=${cwd}/`, ...(folder ? ["--directory"] : [])];
	try {
		const { stdout } = await promisify(execFile)(mac ? "/usr/bin/osascript" : "/usr/bin/zenity", args, {
			timeout: 120000,
		});
		return stdout.replace(/\r?\n$/, "");
	} catch (error) {
		const { code, stderr } = error as { code?: number; stderr?: string };
		if (mac ? stderr?.includes("(-128)") : code === 1) return null;
		throw new NshHostError("PICK_FAILED", "Picker unavailable");
	}
}

export async function windowsPicker(folder: boolean, literature: boolean): Promise<string[]> {
	if (process.platform !== "win32") throw new NshHostError("PICK_FAILED", "Picker unavailable");
	const dialog = folder
		? "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog"
		: "$dialog = New-Object System.Windows.Forms.OpenFileDialog";
	const options = literature && !folder ? "$dialog.Multiselect=$true; $dialog.Filter='PDF|*.pdf'" : "";
	const result = folder ? "$dialog.SelectedPath" : "$dialog.FileNames";
	const script = [
		"$ErrorActionPreference='Stop'",
		"[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
		"Add-Type -AssemblyName System.Windows.Forms",
		dialog,
		options,
		`if ($dialog.ShowDialog() -eq 'OK') { ConvertTo-Json -InputObject @(${result}) -Compress }`,
	].join("\n");
	const { stdout } = await promisify(execFile)(
		"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
		["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
		{ timeout: 120000, windowsHide: true },
	);
	return stdout.trim() ? JSON.parse(stdout) : [];
}

export async function requireDirectory(ctx: NshHostContext, cwd: string) {
	try {
		const dir = await workspacePath(ctx, cwd);
		if (!(await stat(dir)).isDirectory()) throw Error();
		await access(dir, constants.R_OK | constants.X_OK);
		return dir;
	} catch {
		throw new NshHostError("WORKSPACE_UNAVAILABLE", "Workspace unavailable");
	}
}

export function normalizePreselectedPath(rawPath: unknown): string {
	if (typeof rawPath !== "string" || !rawPath.trim() || /[\0\r\n]/.test(rawPath)) {
		throw new NshHostError("ATTACHMENT_UNREADABLE", "Cannot read attachment");
	}
	let normalized = rawPath;
	if (/^file:\/\//i.test(rawPath)) {
		try {
			const url = new URL(rawPath);
			if (url.hostname && url.hostname.toLowerCase() !== "localhost") {
				throw new NshHostError("ATTACHMENT_UNREADABLE", "Remote file URL is not allowed");
			}
			normalized = fileURLToPath(url);
		} catch (error) {
			if (error instanceof NshHostError) throw error;
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Invalid file URL");
		}
	} else if (rawPath.startsWith("~/")) {
		normalized = join(homedir(), rawPath.slice(2));
	}
	if (!normalized.trim() || /[\0\r\n]/.test(normalized)) {
		throw new NshHostError("ATTACHMENT_UNREADABLE", "Cannot read attachment");
	}
	return normalized;
}

const selectedAttachmentsByCtx = new WeakMap<NshHostContext, Set<string>>();

function getSelectedAttachmentSet(ctx: NshHostContext): Set<string> {
	let set = selectedAttachmentsByCtx.get(ctx);
	if (!set) {
		set = new Set<string>();
		selectedAttachmentsByCtx.set(ctx, set);
	}
	return set;
}

export function isSelectedAttachmentPath(ctx: NshHostContext, canonicalPath: string): boolean {
	return selectedAttachmentsByCtx.get(ctx)?.has(canonicalPath) ?? false;
}

export function conversationFiles(ctx: NshHostContext, choose = pick) {
	const selected = getSelectedAttachmentSet(ctx);
	async function readable(path: string): Promise<Stats> {
		try {
			const linfo = lstatSync(path);
			if (linfo.isSymbolicLink() || !linfo.isFile()) throw Error();
			const safe = await publicPath(ctx, await realpath(path));
			if (safe !== path || /[\r\n]/.test(safe)) throw Error();
			assertAllowedAttachmentLocation(safe);
			const { fd, finfo } = openVerifiedRegularFile(safe, linfo, ATTACHMENT_OPEN_FLAGS);
			closeSync(fd);
			return finfo;
		} catch {
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Cannot read attachment");
		}
	}
	return {
		async authorize(cwd: string) {
			const folder = await choose(true, ctx.defaultCwd);
			if (!folder) return false;
			const root = await publicPath(ctx, await realpath(folder), true);
			if (root !== (await realpath(cwd).catch(() => "")))
				throw new NshHostError("WORKSPACE_MISMATCH", "Choose original folder");
			ctx.workspaceRoots.add(root);
			return true;
		},
		async pick(rawPath?: unknown) {
			const path =
				rawPath === undefined || rawPath === null
					? await choose(false, ctx.defaultCwd)
					: normalizePreselectedPath(rawPath);
			if (!path) return null;
			const leaf = lstatSync(path, { throwIfNoEntry: false });
			if (!leaf || leaf.isSymbolicLink() || !leaf.isFile()) {
				throw new NshHostError("ATTACHMENT_UNREADABLE", "Cannot read attachment");
			}
			const canonical = await realpath(path).catch(() => "");
			if (!canonical) {
				throw new NshHostError("ATTACHMENT_UNREADABLE", "Cannot read attachment");
			}
			const finfo = await readable(canonical);
			const sizeBytes = Number.isFinite(finfo.size) && finfo.size >= 0 ? finfo.size : undefined;
			selected.add(canonical);
			return {
				path: canonical,
				name: basename(canonical),
				id: canonical,
				kind: isImageExtension(canonical) ? ("image" as const) : ("file" as const),
				...(sizeBytes !== undefined ? { sizeBytes } : {}),
			};
		},
		async validate(raw: unknown) {
			if (!Array.isArray(raw)) throw new NshHostError("INVALID_ARGS", "Expected attachments");
			for (const path of raw) {
				if (!selected.has(path)) throw new NshHostError("ATTACHMENT_UNREADABLE", "Select the file again");
				await readable(path);
			}
		},
		async load(raw: unknown) {
			if (!Array.isArray(raw)) throw new NshHostError("INVALID_ARGS", "Expected attachments");
			for (const path of raw) {
				if (!selected.has(path)) throw new NshHostError("ATTACHMENT_UNREADABLE", "Select the file again");
				await readable(path);
			}
			return loadValidatedImageAttachments(ctx, raw as string[]);
		},
	};
}
