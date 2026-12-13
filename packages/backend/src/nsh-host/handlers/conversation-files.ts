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
import { basename, extname } from "node:path";
import { promisify } from "node:util";
import type { ImageInput } from "@drone/shared";
import { type NshHostContext, NshHostError } from "../types";
import { publicPath, workspacePath } from "./workspace";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_IMAGE_COUNT = 8;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const PROTECTED_ATTACHMENT_PREFIXES = [
	"/etc",
	"/private/etc",
	"/system",
	"/usr",
	"/bin",
	"/sbin",
	"/dev",
	"/proc",
	"/sys",
	"/boot",
	"/lib",
	"/root",
];
const SENSITIVE_HIDDEN_SEGMENTS = new Set([
	".ssh",
	".gnupg",
	".aws",
	".kube",
	".docker",
	".gemini",
	".pi",
	".netrc",
	".npmrc",
	".git-credentials",
]);

const ATTACHMENT_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function normalizeAttachmentPath(filePath: string, platform: NodeJS.Platform = process.platform): string {
	const stripped = platform === "win32" ? filePath.replace(/^\\\\\?\\/, "") : filePath;
	const unified = stripped.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
	return platform === "darwin" || platform === "win32" ? unified.normalize("NFC").toLowerCase() : unified;
}

export function isImageExtension(filePath: string): boolean {
	return IMAGE_EXTENSIONS.has(extname(filePath).toLowerCase());
}

export function detectImageMime(header: Buffer): string | null {
	if (
		header.length >= 8 &&
		header[0] === 0x89 &&
		header[1] === 0x50 &&
		header[2] === 0x4e &&
		header[3] === 0x47 &&
		header[4] === 0x0d &&
		header[5] === 0x0a &&
		header[6] === 0x1a &&
		header[7] === 0x0a
	) {
		return "image/png";
	}
	if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
		return "image/jpeg";
	}
	if (
		header.length >= 6 &&
		header[0] === 0x47 &&
		header[1] === 0x49 &&
		header[2] === 0x46 &&
		header[3] === 0x38 &&
		(header[4] === 0x37 || header[4] === 0x39) &&
		header[5] === 0x61
	) {
		return "image/gif";
	}
	if (
		header.length >= 12 &&
		header[0] === 0x52 &&
		header[1] === 0x49 &&
		header[2] === 0x46 &&
		header[3] === 0x46 &&
		header[8] === 0x57 &&
		header[9] === 0x45 &&
		header[10] === 0x42 &&
		header[11] === 0x50
	) {
		return "image/webp";
	}
	return null;
}

export function assertAllowedAttachmentLocation(
	canonical: string,
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): void {
	const folded = normalizeAttachmentPath(canonical, platform);
	for (const prefix of PROTECTED_ATTACHMENT_PREFIXES) {
		if (folded === prefix || folded.startsWith(`${prefix}/`)) {
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Protected system path is not allowed");
		}
	}
	if (platform === "win32") {
		const winRoots = [env.SystemRoot?.trim(), env.WINDIR?.trim(), "C:\\Windows"].filter((v): v is string =>
			Boolean(v),
		);
		for (const winRoot of winRoots) {
			const foldedWin = normalizeAttachmentPath(winRoot, platform);
			if (folded === foldedWin || folded.startsWith(`${foldedWin}/`)) {
				throw new NshHostError("ATTACHMENT_UNREADABLE", "Protected system path is not allowed");
			}
		}
	}
	if (folded.includes("/library/keychains/") || folded.endsWith("/library/keychains")) {
		throw new NshHostError("ATTACHMENT_UNREADABLE", "Protected system path is not allowed");
	}
	const segments = folded.split("/");
	for (const segment of segments) {
		if (SENSITIVE_HIDDEN_SEGMENTS.has(segment)) {
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Sensitive hidden directory is not allowed");
		}
	}
}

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
): { image?: ImageInput; byteLength: number } {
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
		return { image: { data: data.toString("base64"), mimeType }, byteLength: data.length };
	} finally {
		closeSync(fd);
	}
}

export async function loadValidatedImageAttachments(
	ctx: NshHostContext,
	paths: readonly string[],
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
		if (read.image) {
			images.push(read.image);
			totalBytes += read.byteLength;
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

export function conversationFiles(ctx: NshHostContext, choose = pick) {
	const selected = new Set<string>();
	async function readable(path: string) {
		try {
			const linfo = lstatSync(path);
			if (linfo.isSymbolicLink() || !linfo.isFile()) throw Error();
			const safe = await publicPath(ctx, await realpath(path));
			if (safe !== path || /[\r\n]/.test(safe)) throw Error();
			assertAllowedAttachmentLocation(safe);
			const { fd } = openVerifiedRegularFile(safe, linfo, ATTACHMENT_OPEN_FLAGS);
			closeSync(fd);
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
		async pick() {
			const path = await choose(false, ctx.defaultCwd);
			if (!path) return null;
			const leaf = lstatSync(path, { throwIfNoEntry: false });
			if (!leaf || leaf.isSymbolicLink() || !leaf.isFile()) {
				throw new NshHostError("ATTACHMENT_UNREADABLE", "Cannot read attachment");
			}
			const canonical = await realpath(path).catch(() => "");
			await readable(canonical);
			selected.add(canonical);
			return {
				path: canonical,
				name: basename(canonical),
				id: canonical,
				kind: isImageExtension(canonical) ? ("image" as const) : ("file" as const),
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
