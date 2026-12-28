import { extname } from "node:path";
import { NshHostError } from "../types";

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
const WINDOWS_RESERVED_DOS_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const WINDOWS_DEVICE_OR_UNC_RE =
	/^(?:[/\\]{2}\.[/\\]|[/\\]{2}\?[/\\](?:unc[/\\]|globalroot(?:[/\\]|$)|volume\{)|[/\\]{2}[^/?.\s])/i;

function normalizeAttachmentPath(filePath: string, platform: NodeJS.Platform = process.platform): string {
	const stripped = platform === "win32" ? filePath.replace(/^[/\\]{2}\?[/\\]/, "") : filePath;
	const unified =
		stripped
			.replaceAll("\\", "/")
			.replaceAll(/\/{2,}/g, "/")
			.replace(/\/+$/, "") || "/";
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
	if (
		header.length >= 4 &&
		header[0] === 0xff &&
		header[1] === 0xd8 &&
		header[2] === 0xff &&
		(header[3] ?? 0) >= 0xc0
	) {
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
	if (platform === "win32" && WINDOWS_DEVICE_OR_UNC_RE.test(canonical)) {
		throw new NshHostError("ATTACHMENT_UNREADABLE", "Protected system path is not allowed");
	}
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
		if (platform === "win32" && WINDOWS_RESERVED_DOS_DEVICE_RE.test(segment)) {
			throw new NshHostError("ATTACHMENT_UNREADABLE", "Protected system path is not allowed");
		}
	}
}
