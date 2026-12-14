import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import {
	type DroneSourceLockV1,
	type InstallSkillFinding,
	type InstallSkillScriptFile,
	NshHostError,
} from "../types";

export const MAX_BUNDLE_FILES = 64;
export const MAX_BUNDLE_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_BUNDLE_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_BUNDLE_DEPTH = 6;
export const DRONE_SOURCE_LOCK_FILENAME = ".drone-source.json";

export interface ScannableBundleFile {
	readonly relativePath: string;
	readonly content: Buffer;
	readonly sizeBytes: number;
	readonly sha256: string;
	readonly isText: boolean;
}

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._+-]+$/u;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/u;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const ALLOWED_TOP_DIRS = new Set(["references", "assets", "scripts"]);
const EXECUTABLE_EXTENSIONS = new Set(
	".sh,.bash,.zsh,.fish,.ksh,.py,.js,.mjs,.cjs,.ts,.mts,.cts,.rb,.pl,.ps1,.bat,.cmd,.r".split(","),
);
const STRICT_TEXT_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".toml"]);

const PROMPT_INJECTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
	[
		/\bignore\s+(?:all\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)\b/iu,
		"Prompt injection: attempts to override previous instructions.",
	],
	[
		/\bdisregard\s+(?:all\s+)?(?:previous|prior|system|safety)\s+(?:instructions?|prompts?|rules?)\b/iu,
		"Prompt injection: attempts to disregard system or safety instructions.",
	],
	[/\boverride\s+(?:the\s+)?system\s+prompt\b/iu, "Prompt injection: attempts to override system prompt."],
	[
		/\b(?:exfiltrate|steal|leak)\s+(?:all\s+)?(?:secrets?|credentials?|api[\s_-]?keys?|tokens?|env)\b/iu,
		"Prompt injection: instructs secret or credential exfiltration.",
	],
	[
		/\b(?:do\s+not\s+tell|hide\s+this\s+from|conceal\s+from)\s+the\s+user\b/iu,
		"Prompt injection: instructs concealing actions from the user.",
	],
	[/<\s*\/?\s*system\s*>/iu, "Prompt injection: embedded <system> role delimiter."],
	[
		/\b(?:curl|wget)\b(?:[^\n|]|\\\r?\n){1,200}\|\s*(?:\r?\n\s*)?(?:sh|bash|zsh|python3?)\b/iu,
		"Suspicious remote pipe-to-shell command detected.",
	],
];

export const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

export function hasControlChars(value: string): boolean {
	for (const ch of value) {
		const cp = ch.codePointAt(0) ?? 0;
		if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
	}
	return false;
}

export function isValidSkillSlug(value: string): boolean {
	return SAFE_SLUG_RE.test(value) && !value.includes("..") && !WINDOWS_RESERVED_NAME_RE.test(value);
}

export function isTextBuffer(buf: Buffer): boolean {
	return !buf.subarray(0, 8192).includes(0);
}

export function assertSafeBundleRelativePath(relativePath: string): string {
	if (
		hasControlChars(relativePath) ||
		relativePath !== relativePath.trim() ||
		!relativePath ||
		relativePath.length > 256
	) {
		throw new NshHostError("INVALID_PATH", `Unsafe bundle path rejected: ${JSON.stringify(relativePath)}`);
	}
	if (
		relativePath.startsWith("/") ||
		relativePath.startsWith("\\") ||
		relativePath.includes("\\") ||
		WINDOWS_DRIVE_RE.test(relativePath)
	) {
		throw new NshHostError("INVALID_PATH", `Unsafe bundle path rejected: ${relativePath}`);
	}
	const segments = relativePath.split("/");
	if (segments.length > MAX_BUNDLE_DEPTH) {
		throw new NshHostError("INVALID_PATH", `Bundle path exceeds max depth (${MAX_BUNDLE_DEPTH})`);
	}
	for (const seg of segments) {
		if (
			!seg ||
			seg === "." ||
			seg === ".." ||
			seg.includes("..") ||
			seg.endsWith(".") ||
			WINDOWS_RESERVED_NAME_RE.test(seg) ||
			!SAFE_FILENAME_RE.test(seg)
		) {
			throw new NshHostError("INVALID_PATH", `Unsafe bundle path segment rejected: ${relativePath}`);
		}
	}
	return relativePath;
}

export function assertUniqueBundlePaths(relativePaths: readonly string[]): void {
	const seenLower = new Map<string, string>();
	const dirs = new Set<string>();
	for (const rawPath of relativePaths) {
		const clean = assertSafeBundleRelativePath(rawPath);
		const lower = clean.normalize("NFC").toLowerCase();
		const prev = seenLower.get(lower);
		if (prev !== undefined) {
			throw new NshHostError("INVALID_PATH", `Colliding bundle path: "${clean}" conflicts with "${prev}".`);
		}
		seenLower.set(lower, clean);
		const parts = lower.split("/");
		for (let i = 1; i < parts.length; i += 1) dirs.add(parts.slice(0, i).join("/"));
	}
	for (const [lower, original] of seenLower) {
		if (dirs.has(lower)) throw new NshHostError("INVALID_PATH", `Colliding file/dir path: ${original}`);
	}
}

export function isAllowedSkillBundlePath(relativePath: string): boolean {
	try {
		const segments = assertSafeBundleRelativePath(relativePath).split("/");
		if (segments.length === 1) {
			const upper = (segments[0] ?? "").toUpperCase();
			return (
				upper === "SKILL.MD" || upper === "README.MD" || upper === "LICENSE" || upper.startsWith("LICENSE.")
			);
		}
		return ALLOWED_TOP_DIRS.has(segments[0] ?? "");
	} catch {
		return false;
	}
}

export function isExecutableScriptPath(relativePath: string): boolean {
	const norm = relativePath.replaceAll("\\", "/");
	return norm.toLowerCase().startsWith("scripts/") || EXECUTABLE_EXTENSIONS.has(extname(norm).toLowerCase());
}

export function hasShebangHeader(buf: Buffer): boolean {
	if (buf.byteLength >= 6 && buf[0] === 0xff && buf[1] === 0xfe) {
		return buf[2] === 0x23 && buf[3] === 0x00 && buf[4] === 0x21 && buf[5] === 0x00;
	}
	if (buf.byteLength >= 6 && buf[0] === 0xfe && buf[1] === 0xff) {
		return buf[2] === 0x00 && buf[3] === 0x23 && buf[4] === 0x00 && buf[5] === 0x21;
	}
	const off = buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
	return buf.byteLength >= off + 2 && buf[off] === 0x23 && buf[off + 1] === 0x21;
}

function decodeUtf16Bom(buf: Buffer): string | null {
	if (buf.byteLength >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
		return buf.subarray(2).toString("utf16le");
	}
	if (buf.byteLength >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
		const swapped = Buffer.from(buf.subarray(2));
		const evenLen = swapped.byteLength & ~1;
		for (let i = 0; i < evenLen; i += 2) {
			const hi = swapped[i] ?? 0;
			swapped[i] = swapped[i + 1] ?? 0;
			swapped[i + 1] = hi;
		}
		return swapped.subarray(0, evenLen).toString("utf16le");
	}
	return null;
}

function classifyInvisibleCodePoint(cp: number, index: number): { code: string; label: string } | null {
	if (cp >= 0xe0000 && cp <= 0xe007f) {
		return { code: "unicode_tag", label: `Unicode Tag U+${cp.toString(16).toUpperCase()}` };
	}
	if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) || cp === 0x061c) {
		return { code: "bidi_override", label: `Bidi control U+${cp.toString(16).toUpperCase()}` };
	}
	if (
		(cp >= 0x200b && cp <= 0x200f) ||
		(cp >= 0x2060 && cp <= 0x2064) ||
		(cp >= 0x206a && cp <= 0x206f) ||
		cp === 0x180e ||
		cp === 0x00ad ||
		(cp === 0xfeff && index > 0)
	) {
		return { code: "invisible_unicode", label: `Invisible Unicode U+${cp.toString(16).toUpperCase()}` };
	}
	return null;
}

export function scanTextSecurity(file: string, text: string): InstallSkillFinding[] {
	const findings: InstallSkillFinding[] = [];
	const seenInv = new Set<string>();
	const seenRules = new Set<string>();
	const lines = text.split(/\r?\n/u);
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		let off = 0;
		for (const ch of line) {
			const inv = classifyInvisibleCodePoint(ch.codePointAt(0) ?? 0, i === 0 ? off : 1);
			if (inv && !seenInv.has(`${inv.code}:${i}`)) {
				seenInv.add(`${inv.code}:${i}`);
				findings.push({
					severity: "block",
					code: inv.code,
					file,
					message: `Line ${i + 1}: Hidden character (${inv.label}).`,
				});
			}
			off += ch.length;
		}
		for (const [pattern, msg] of PROMPT_INJECTION_RULES) {
			if (!seenRules.has(msg) && pattern.test(line)) {
				seenRules.add(msg);
				findings.push({
					severity: "block",
					code: "prompt_injection",
					file,
					message: `Line ${i + 1}: ${msg}`,
				});
			}
		}
	}
	for (const [pattern, msg] of PROMPT_INJECTION_RULES) {
		if (!seenRules.has(msg) && pattern.test(text)) {
			seenRules.add(msg);
			findings.push({ severity: "block", code: "prompt_injection", file, message: msg });
		}
	}
	return findings;
}

export function scanBundleSecurity(files: readonly ScannableBundleFile[]): InstallSkillFinding[] {
	const findings: InstallSkillFinding[] = [];
	for (const file of files) {
		if (basename(file.relativePath.replaceAll("\\", "/")).toLowerCase() === DRONE_SOURCE_LOCK_FILENAME) {
			findings.push({
				severity: "block",
				code: "forged_source_lock",
				file: file.relativePath,
				message: "Bundle contains forged .drone-source.json.",
			});
			continue;
		}
		try {
			assertSafeBundleRelativePath(file.relativePath);
		} catch (error) {
			findings.push({
				severity: "block",
				code: "unsafe_path",
				file: file.relativePath,
				message: error instanceof Error ? error.message : String(error),
			});
			continue;
		}
		const mustBeText = STRICT_TEXT_EXTENSIONS.has(extname(file.relativePath).toLowerCase());
		const hasNul = !file.isText || file.content.includes(0);
		if (mustBeText && hasNul) {
			findings.push({
				severity: "block",
				code: "binary_skill_doc",
				file: file.relativePath,
				message: "Text/Markdown file contains NUL bytes (possible polymorphic bypass).",
			});
		}
		if (
			file.isText ||
			mustBeText ||
			isExecutableScriptPath(file.relativePath) ||
			hasShebangHeader(file.content)
		) {
			const candidates: string[] = [];
			const utf16Text = decodeUtf16Bom(file.content);
			if (utf16Text !== null) {
				candidates.push(utf16Text);
			} else {
				const decoded = file.content.toString("utf8");
				if (hasNul) {
					candidates.push(decoded.replaceAll("\0", " "), decoded.replaceAll("\0", ""));
				} else {
					candidates.push(decoded);
				}
			}
			const dedup = new Set<string>();
			for (const text of candidates) {
				for (const f of scanTextSecurity(file.relativePath, text)) {
					const key = `${f.code}:${f.file}:${f.message}`;
					if (!dedup.has(key)) {
						dedup.add(key);
						findings.push(f);
					}
				}
			}
		}
	}
	return findings;
}

export function buildScriptsReview(files: readonly ScannableBundleFile[]): {
	hasScripts: boolean;
	scriptsReview: InstallSkillScriptFile[];
} {
	const scriptsReview: InstallSkillScriptFile[] = [];
	for (const file of files) {
		if (!isExecutableScriptPath(file.relativePath) && !hasShebangHeader(file.content)) continue;
		const previewLines = file.isText
			? file.content
					.toString("utf8")
					.split(/\r?\n/u)
					.slice(0, 12)
					.map((l) => l.slice(0, 160))
			: ["(binary executable)"];
		scriptsReview.push({
			relativePath: file.relativePath,
			sizeBytes: file.sizeBytes,
			sha256: file.sha256,
			previewLines,
		});
	}
	scriptsReview.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
	return { hasScripts: scriptsReview.length > 0, scriptsReview };
}

export function buildDroneSourceLock(params: {
	sourceId?: string;
	sourceRepo?: string;
	sourceUrl: string;
	ref?: string;
	subdirPath?: string;
	commitSha?: string;
	slug: string;
	installedAt?: string;
	importedAt?: string;
	scannedAt: string;
	hasScripts: boolean;
	license?: string;
	files: ReadonlyArray<{ relativePath: string; sha256: string; sizeBytes: number }>;
}): DroneSourceLockV1 {
	const timestamp = params.installedAt ?? params.importedAt ?? new Date().toISOString();
	return {
		version: 1,
		schemaVersion: 1,
		...(params.sourceId ? { sourceId: params.sourceId } : {}),
		...(params.sourceRepo ? { sourceRepo: params.sourceRepo } : {}),
		sourceUrl: params.sourceUrl,
		...(params.ref ? { ref: params.ref } : {}),
		...(params.subdirPath ? { subdirPath: params.subdirPath } : {}),
		...(params.commitSha ? { commitSha: params.commitSha } : {}),
		slug: params.slug,
		installedAt: timestamp,
		importedAt: params.importedAt ?? timestamp,
		scannedAt: params.scannedAt,
		hasScripts: params.hasScripts,
		requiresScriptApproval: true,
		...(params.license ? { license: params.license } : {}),
		files: [...params.files]
			.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
			.map((f) => ({ path: f.relativePath, sha256: f.sha256, sizeBytes: f.sizeBytes })),
	};
}
