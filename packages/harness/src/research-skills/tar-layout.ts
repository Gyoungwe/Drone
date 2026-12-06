import type { OfficialResearchSkillSource } from "./sources.ts";

const IGNORED_VCS_DOTFILES = new Set([".gitattributes", ".gitignore", ".DS_Store", ".editorconfig"]);

export function safeRelativePath(raw: string): string | null {
	if (!raw || raw.startsWith("/") || raw.includes("\\") || raw.includes(":") || raw.includes("\0")) {
		return null;
	}
	const parts = raw.split("/").filter((part) => part.length > 0);
	if (!parts.length || parts.some((part) => part === "." || part === "..")) return null;
	return parts.join("/");
}

export function archiveRelativePath(raw: string): string | null {
	if (!raw || raw.startsWith("/") || raw.includes("\\") || raw.includes(":") || raw.includes("\0")) {
		return null;
	}
	const parts = raw.replace(/\/+$/u, "").split("/");
	if (parts.some((part) => !part || part === "." || part === "..") || parts.length < 2) return null;
	return safeRelativePath(parts.slice(1).join("/"));
}

export function assertSafeTarRawPath(rawPath: string): void {
	const parts = rawPath.replace(/\/+$/u, "").split("/");
	if (
		!rawPath ||
		rawPath.startsWith("/") ||
		rawPath.includes("\\") ||
		rawPath.includes(":") ||
		rawPath.includes("\0") ||
		parts.some((part) => part === "..")
	) {
		throw new Error(`Unsafe archive path: ${rawPath}`);
	}
}

export const hasHiddenSegment = (rel: string): boolean => rel.split("/").some((part) => part.startsWith("."));

export function isIgnoredDotfile(rel: string): boolean {
	const parts = rel.split("/");
	const base = parts.at(-1);
	if (!base || !IGNORED_VCS_DOTFILES.has(base)) return false;
	return !parts.slice(0, -1).some((part) => part.startsWith("."));
}

export function isSkillMarkdownPath(rel: string, source: OfficialResearchSkillSource): boolean {
	if (!rel.endsWith("/SKILL.md")) return false;
	const prefixes = source.allowedPathPrefixes ?? ["skills/"];
	return prefixes.some((prefix) => rel.startsWith(prefix));
}

export function fallbackSkillName(relativePath: string): string {
	const parts = relativePath.split("/");
	return parts.at(-2) ?? "unknown";
}

export function tarString(header: Buffer, start: number, end: number): string {
	return header.subarray(start, end).toString("utf8").replace(/\0.*$/u, "");
}

export function parsePaxRecords(payload: Buffer): { path: string | null; hasLinkPath: boolean } {
	let offset = 0;
	let path: string | null = null;
	let hasLinkPath = false;
	while (offset < payload.length) {
		const space = payload.indexOf(0x20, offset);
		if (space < 0) break;
		const lenText = payload.subarray(offset, space).toString("ascii");
		if (!/^\d+$/u.test(lenText)) break;
		const len = Number.parseInt(lenText, 10);
		if (!Number.isSafeInteger(len) || len <= space - offset || offset + len > payload.length) break;
		const record = payload
			.subarray(space + 1, offset + len)
			.toString("utf8")
			.replace(/\n$/u, "");
		if (record.startsWith("path=")) path = record.slice(5);
		if (record.startsWith("linkpath=")) hasLinkPath = true;
		offset += len;
	}
	return { path, hasLinkPath };
}

export function parsePaxPath(payload: Buffer): string | null {
	return parsePaxRecords(payload).path;
}

export function headerRawPath(header: Buffer, paxPath: string | null, gnuPath: string | null): string {
	if (paxPath) return paxPath;
	if (gnuPath) return gnuPath;
	const name = tarString(header, 0, 100);
	const prefix = tarString(header, 345, 500);
	return prefix ? `${prefix}/${name}` : name;
}
