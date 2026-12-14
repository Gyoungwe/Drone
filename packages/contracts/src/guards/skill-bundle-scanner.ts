import { basename, extname } from "node:path";
import type { InstallSkillFinding, InstallSkillScriptFile } from "../nsh-protocol/types-skills.ts";
import {
	assertSafeBundleRelativePath,
	DRONE_SOURCE_LOCK_FILENAME,
	hasShebangHeader,
	isExecutableScriptPath,
	type ScannableBundleFile,
} from "./skill-bundle-paths.ts";

export * from "./skill-bundle-paths.ts";

const STRICT_TEXT_EXTENSIONS = new Set([
	".md",
	".markdown",
	".txt",
	".json",
	".yaml",
	".yml",
	".toml",
	".html",
	".htm",
	".xml",
	".svg",
	".rst",
	".tex",
	".csv",
	".tsv",
	".org",
	".adoc",
	".ini",
	".cfg",
	".conf",
]);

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

function decodeCandidateTexts(buf: Buffer, hasNul: boolean): string[] {
	const utf16Text = decodeUtf16Bom(buf);
	if (utf16Text !== null) return [utf16Text];
	const decoded = buf.toString("utf8");
	return hasNul ? [decoded.replaceAll("\0", " "), decoded.replaceAll("\0", "")] : [decoded];
}

function scanSingleBundleFile(file: ScannableBundleFile): InstallSkillFinding[] {
	if (basename(file.relativePath.replaceAll("\\", "/")).toLowerCase() === DRONE_SOURCE_LOCK_FILENAME) {
		return [
			{
				severity: "block",
				code: "forged_source_lock",
				file: file.relativePath,
				message: "Bundle contains forged .drone-source.json.",
			},
		];
	}
	try {
		assertSafeBundleRelativePath(file.relativePath);
	} catch (error) {
		return [
			{
				severity: "block",
				code: "unsafe_path",
				file: file.relativePath,
				message: error instanceof Error ? error.message : String(error),
			},
		];
	}
	const findings: InstallSkillFinding[] = [];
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
		const dedup = new Set<string>();
		for (const text of decodeCandidateTexts(file.content, hasNul)) {
			for (const f of scanTextSecurity(file.relativePath, text)) {
				const key = `${f.code}:${f.file}:${f.message}`;
				if (!dedup.has(key)) {
					dedup.add(key);
					findings.push(f);
				}
			}
		}
	}
	return findings;
}

export function scanBundleSecurity(files: readonly ScannableBundleFile[]): InstallSkillFinding[] {
	const findings: InstallSkillFinding[] = [];
	for (const file of files) findings.push(...scanSingleBundleFile(file));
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
