#!/usr/bin/env node
/**
 * Deterministic bilingual update changelog generator for Drone CI (rolling & stable).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isMainModule } from "./is-main-module.mjs";

export const MAX_ENTRIES = 30;
export const MAX_JSON_BYTES = 256 * 1024;
export const MAX_NOTES_BYTES = 2 * 1024;
const FALLBACK_COMMIT_LIMIT = 10;
const FALLBACK_ZH = "常规稳定性维护与底层依赖优化";
const FALLBACK_EN = "Routine stability improvements and maintenance";
const NOISE_RE = /^(?:chore|ci|test|docs|style|build)(?:\([^)]*\))?!?:\s*|^Merge\s+/i;
const CONV_RE = /^([a-z]+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/i;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
// All HTML/link patterns are linear-time: attribute runs stop at `<`/`[`/newline, closers are searched once.
const TAG_RE = /<!--|<(\/?)([a-z][a-z0-9-]*)(?:\s[^<>]*)?\/?>/gi;
const RESIDUAL_TAG_RE = /<(?=\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>)/gi;
const DROP_TAGS = new Set("script style iframe object embed svg math noscript template summary".split(" "));
const CONTROL_CHARS_RE = /[^\P{Cc}\t\n]/gu;
const CHAR_REF_RE = /&(?!(?:amp|lt|gt|quot);)(?=#\d|#x[0-9a-f]|[a-z][a-z0-9]*;)/gi;
const DETAILS_OPEN_RE = /<details(\s[^<>]*)?>/gi;
const ZH_LANG_RE = /\blang\s*=\s*["']?zh-cn(?![\w-])/i;
const NON_HTTPS_SCHEME = String.raw`(?!https:)[a-z][a-z0-9+.\\-]*:`;
const LINK_RULES = [
	[/\]\(\s*</g, "]("],
	[/^( {0,3}\[[^[\]\n]*\]:\s*)</gim, "$1"],
	[new RegExp(String.raw`\[([^\[\]\n]*)\]\(\s*${NON_HTTPS_SCHEME}[^)\n[]*\)+`, "gi"), "$1"],
	[new RegExp(String.raw`\]\(\s*${NON_HTTPS_SCHEME}`, "gi"), "] ("],
	[new RegExp(String.raw`^ {0,3}\[[^\[\]\n]*\]:\s*${NON_HTTPS_SCHEME}\S*`, "gim"), ""],
	[new RegExp(String.raw`<${NON_HTTPS_SCHEME}[^<>\s]*>`, "gi"), ""],
];
const BUCKET_DEFS = [
	["feat", "能力增强", "Enhancements"],
	["fix", "问题修复与性能优化", "Fixes & Performance"],
	["ui", "体验与界面优化", "UI & Experience"],
];
const FLAGS = new Set(
	"mode version seq drone-dir nsh-dir prev-drone-sha prev-nsh-sha commit-sha nsh-commit-sha prev-changelog body-file body published-at out notes-out".split(
		" ",
	),
);

export const safeJsonParse = (raw) =>
	JSON.parse(raw, (key, value) => (DANGEROUS_KEYS.has(key) ? undefined : value));

export function truncateUtf8Bytes(text, maxBytes) {
	const str = String(text ?? "");
	if (maxBytes <= 0) return "";
	if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
	const limit = Math.max(0, maxBytes - 3);
	let used = 0;
	let out = "";
	for (const ch of str) {
		const size = Buffer.byteLength(ch, "utf8");
		if (used + size > limit) break;
		out += ch;
		used += size;
	}
	return `${out.trimEnd()}${limit > 0 ? "..." : ""}`;
}

function findBlockEnd(text, from, name, unclosed) {
	if (unclosed.has(name)) return -1;
	const closer = name === "!--" ? /-->/g : new RegExp(String.raw`<\/${name}\s*>`, "gi");
	closer.lastIndex = from;
	const hit = closer.exec(text);
	if (!hit) unclosed.add(name);
	return hit ? hit.index + hit[0].length : -1;
}

function stripHtml(text) {
	const re = new RegExp(TAG_RE.source, "gi");
	const unclosed = new Set();
	const parts = [];
	let cursor = 0;
	for (let m = re.exec(text); m; m = re.exec(text)) {
		const name = m[0] === "<!--" ? "!--" : m[2].toLowerCase();
		const isBlock = name === "!--" || (!m[1] && DROP_TAGS.has(name));
		const end = isBlock ? findBlockEnd(text, re.lastIndex, name, unclosed) : re.lastIndex;
		if (end < 0 && name === "!--") continue;
		parts.push(text.slice(cursor, m.index));
		cursor = end < 0 ? re.lastIndex : end;
		re.lastIndex = cursor;
	}
	parts.push(text.slice(cursor));
	return parts.join("").replaceAll(RESIDUAL_TAG_RE, "&lt;");
}

export function sanitizeMarkdown(raw) {
	const base = String(raw ?? "")
		.slice(0, MAX_JSON_BYTES)
		.replaceAll(/\r\n?/g, "\n")
		.replaceAll(CONTROL_CHARS_RE, "")
		.replaceAll(CHAR_REF_RE, "&amp;");
	return LINK_RULES.reduce((acc, [re, to]) => acc.replaceAll(re, to), stripHtml(base))
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replaceAll(/\n{3,}/g, "\n\n")
		.trim();
}

export function cleanCommitSubject(raw) {
	return sanitizeMarkdown(raw)
		.replaceAll(/\s+/g, " ")
		.replaceAll(/\s*\(#\d+\)\s*$/g, "")
		.replaceAll(/\s*\(\s*(?:Item\s*#?\d+|I\d{3,}|T\d{2,}|PM-\d+)[^()]*\)/gi, "")
		.replaceAll(/\s*\[\s*(?:Item\s*#?\d+|I\d{3,}|T\d{2,}|PM-\d+)[^[\]]*\]/gi, "")
		.replace(/^(?:Item\s*#?\d+|I\d{3,}|T\d{2,}|PM-\d+)\s*[:-]\s*/i, "")
		.replaceAll(/\s{2,}/g, " ")
		.replace(/(?<![\s:-])[\s:-]+$/, "")
		.trim();
}

export function classifyCommit(subject, source = "drone") {
	const trimmed = String(subject ?? "").trim();
	if (!trimmed || NOISE_RE.test(trimmed)) return null;
	const match = CONV_RE.exec(trimmed);
	const type = match ? match[1].toLowerCase() : "";
	const scope = match ? String(match[2] ?? "").toLowerCase() : "";
	const body = cleanCommitSubject(match ? match[4] : trimmed);
	if (!body) return null;
	if (type === "fix" || type === "perf") return { bucket: "fix", text: body };
	if (type === "ui" || type === "ux" || type === "refactor") return { bucket: "ui", text: body };
	if (source === "drone-nsh" && (!type || /\b(?:ui|ux|shell|modal|sidebar)\b/.test(scope))) {
		return { bucket: "ui", text: body };
	}
	return { bucket: "feat", text: body };
}

export function buildRollingNotes(droneCommits, nshCommits) {
	const buckets = { feat: [], fix: [], ui: [] };
	const seen = { feat: new Set(), fix: new Set(), ui: new Set() };
	for (const [list, src] of [
		[droneCommits, "drone"],
		[nshCommits, "drone-nsh"],
	]) {
		for (const raw of list ?? []) {
			const item = classifyCommit(raw, src);
			if (!item) continue;
			const key = item.text.toLowerCase();
			if (seen[item.bucket].has(key)) continue;
			seen[item.bucket].add(key);
			buckets[item.bucket].push(item.text);
		}
	}
	const sectionsZh = [];
	const sectionsEn = [];
	for (const [key, zhTitle, enTitle] of BUCKET_DEFS) {
		if (buckets[key].length === 0) continue;
		const lines = buckets[key].map((line) => `- ${line}`).join("\n");
		sectionsZh.push(`### ${zhTitle}\n${lines}`);
		sectionsEn.push(`### ${enTitle}\n${lines}`);
	}
	return {
		notesZh: sectionsZh.length > 0 ? sectionsZh.join("\n\n") : FALLBACK_ZH,
		notesEn: sectionsEn.length > 0 ? sectionsEn.join("\n\n") : FALLBACK_EN,
	};
}

function findZhDetails(input) {
	const re = new RegExp(DETAILS_OPEN_RE.source, "gi");
	for (let m = re.exec(input); m; m = re.exec(input)) {
		if (!ZH_LANG_RE.test(m[1] ?? "")) continue;
		const close = /<\/details\s*>/gi;
		close.lastIndex = re.lastIndex;
		const hit = close.exec(input);
		if (!hit) return null;
		return { start: m.index, end: hit.index + hit[0].length, inner: input.slice(re.lastIndex, hit.index) };
	}
	return null;
}

export function parseBilingualReleaseBody(rawMarkdown) {
	const input = String(rawMarkdown ?? "").replaceAll(/\r\n?/g, "\n");
	const zhMatch = findZhDetails(input);
	if (zhMatch) {
		const enRaw = `${input.slice(0, zhMatch.start)}\n${input.slice(zhMatch.end)}`;
		const notesZh = sanitizeMarkdown(zhMatch.inner);
		const notesEn = sanitizeMarkdown(enRaw);
		return { notesZh: notesZh || notesEn || FALLBACK_ZH, notesEn: notesEn || notesZh || FALLBACK_EN };
	}
	const cleaned = sanitizeMarkdown(input);
	return cleaned ? { notesZh: cleaned, notesEn: cleaned } : { notesZh: FALLBACK_ZH, notesEn: FALLBACK_EN };
}

function normalizeEntry(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	if (typeof raw.version !== "string" || !raw.version.trim()) return null;
	const entry = {
		version: raw.version.trim(),
		publishedAt:
			typeof raw.publishedAt === "string" && raw.publishedAt ? raw.publishedAt : new Date().toISOString(),
		notesZh: sanitizeMarkdown(raw.notesZh ?? "") || FALLBACK_ZH,
		notesEn: sanitizeMarkdown(raw.notesEn ?? "") || FALLBACK_EN,
	};
	if (Number.isSafeInteger(raw.seq) && raw.seq > 0) entry.seq = raw.seq;
	if (typeof raw.commitSha === "string" && SHA_RE.test(raw.commitSha.trim())) {
		entry.commitSha = raw.commitSha.trim().toLowerCase().slice(0, 12);
	}
	if (typeof raw.nshCommitSha === "string" && SHA_RE.test(raw.nshCommitSha.trim())) {
		entry.nshCommitSha = raw.nshCommitSha.trim().toLowerCase().slice(0, 12);
	}
	return entry;
}

export function mergeAndTrimChangelog(existingDoc, newEntry, channel, opts = {}) {
	const maxEntries = opts.maxEntries ?? MAX_ENTRIES;
	const maxBytes = opts.maxBytes ?? MAX_JSON_BYTES;
	const updatedAt = opts.updatedAt ?? newEntry.publishedAt ?? new Date().toISOString();
	const normalizedNew = normalizeEntry(newEntry);
	if (!normalizedNew) throw new Error("Invalid changelog entry: version is required");

	const prev = Array.isArray(existingDoc?.entries)
		? existingDoc.entries.map(normalizeEntry).filter(Boolean)
		: [];
	const deduped = prev.filter((item) =>
		channel === "rolling" ? item.seq !== normalizedNew.seq : item.version !== normalizedNew.version,
	);
	const entries = [normalizedNew, ...deduped].slice(0, maxEntries);
	const buildDoc = () => ({ schemaVersion: 1, channel, updatedAt, entries });
	const byteLen = () => Buffer.byteLength(`${JSON.stringify(buildDoc(), null, 2)}\n`, "utf8");
	while (entries.length > 1 && byteLen() > maxBytes) entries.pop();
	if (byteLen() > maxBytes && entries.length === 1) {
		const skeleton = { ...buildDoc(), entries: [{ ...entries[0], notesZh: "", notesEn: "" }] };
		const overhead = Buffer.byteLength(`${JSON.stringify(skeleton, null, 2)}\n`, "utf8");
		const perField = Math.max(64, Math.floor((maxBytes - overhead - 32) / 2));
		entries[0].notesZh = truncateUtf8Bytes(entries[0].notesZh, perField);
		entries[0].notesEn = truncateUtf8Bytes(entries[0].notesEn, perField);
	}
	return buildDoc();
}

export function buildCompactNotes(entry, maxBytes = MAX_NOTES_BYTES) {
	const meta = [];
	if (entry.commitSha) meta.push(`Drone ${entry.commitSha}`);
	if (entry.nshCommitSha) meta.push(`drone-nsh ${entry.nshCommitSha}`);
	const header =
		entry.seq !== undefined
			? `Rolling hot-update seq ${entry.seq}${meta.length > 0 ? ` (${meta.join(", ")})` : ""}`
			: `Drone v${entry.version}`;
	return truncateUtf8Bytes(`${header}\n\n${entry.notesZh || FALLBACK_ZH}`, maxBytes);
}

const runGit = (cwd, args) =>
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function readRepoCommits(repoDir, prevSha, fallbackLimit = FALLBACK_COMMIT_LIMIT) {
	if (!repoDir || !existsSync(repoDir)) return [];
	const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);
	const cleanPrev = typeof prevSha === "string" && SHA_RE.test(prevSha.trim()) ? prevSha.trim() : "";
	let useRange = false;
	if (cleanPrev) {
		try {
			const resolvedPrev = runGit(repoDir, ["rev-parse", "--verify", `${cleanPrev}^{commit}`]);
			if (resolvedPrev === headSha) return [];
			runGit(repoDir, ["merge-base", "--is-ancestor", resolvedPrev, "HEAD"]);
			useRange = true;
		} catch {
			useRange = false;
		}
	}
	const gitArgs = useRange
		? ["log", `${cleanPrev}..HEAD`, "--no-merges", "--pretty=format:%s"]
		: ["log", "-n", String(fallbackLimit), "--no-merges", "--pretty=format:%s"];
	const output = runGit(repoDir, gitArgs);
	return output ? output.split(/\r?\n/).filter(Boolean) : [];
}

function readShortSha(repoDir, fallback) {
	if (fallback && SHA_RE.test(fallback.trim())) return fallback.trim().toLowerCase().slice(0, 12);
	if (!repoDir || !existsSync(repoDir)) return undefined;
	try {
		return runGit(repoDir, ["rev-parse", "--short=12", "HEAD"]).toLowerCase();
	} catch {
		return undefined;
	}
}

export function parseArgs(argv) {
	const opts = {};
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i].startsWith("--") ? argv[i].slice(2) : "";
		if (!FLAGS.has(flag) || i + 1 >= argv.length)
			throw new Error(`Unknown or incomplete argument: ${argv[i]}`);
		const key = flag.replaceAll(/-([a-z])/g, (_, ch) => ch.toUpperCase());
		opts[key] = argv[++i];
	}
	return opts;
}

export function runCli(opts) {
	const mode = opts.mode;
	if (mode !== "rolling" && mode !== "stable") throw new Error(`Invalid --mode: ${mode}`);
	if (!opts.version || !opts.out) throw new Error("Missing required --version or --out");
	const publishedAt = opts.publishedAt || new Date().toISOString();
	let prevDoc = null;
	if (opts.prevChangelog && existsSync(opts.prevChangelog)) {
		try {
			prevDoc = safeJsonParse(readFileSync(opts.prevChangelog, "utf8"));
		} catch {
			prevDoc = null;
		}
	}
	let entry;
	if (mode === "rolling") {
		const seq = Number(opts.seq);
		if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error(`Invalid --seq: ${opts.seq}`);
		const droneDir = opts.droneDir || ".";
		const prevNshSha = opts.prevNshSha || prevDoc?.entries?.[0]?.nshCommitSha || "";
		const notes = buildRollingNotes(
			readRepoCommits(droneDir, opts.prevDroneSha),
			opts.nshDir ? readRepoCommits(opts.nshDir, prevNshSha) : [],
		);
		entry = {
			version: opts.version,
			seq,
			commitSha: readShortSha(droneDir, opts.commitSha),
			nshCommitSha: readShortSha(opts.nshDir, opts.nshCommitSha),
			publishedAt,
			...notes,
		};
	} else {
		const body =
			opts.bodyFile && existsSync(opts.bodyFile) ? readFileSync(opts.bodyFile, "utf8") : (opts.body ?? "");
		entry = { version: opts.version, publishedAt, ...parseBilingualReleaseBody(body) };
	}
	const doc = mergeAndTrimChangelog(prevDoc, entry, mode, { updatedAt: publishedAt });
	const outPath = resolve(opts.out);
	mkdirSync(dirname(outPath), { recursive: true });
	writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
	const compactNotes = buildCompactNotes(doc.entries[0]);
	if (opts.notesOut) {
		const notesPath = resolve(opts.notesOut);
		mkdirSync(dirname(notesPath), { recursive: true });
		writeFileSync(notesPath, `${compactNotes}\n`, "utf8");
	}
	return { doc, compactNotes, outPath };
}

if (isMainModule(import.meta.url)) {
	const result = runCli(parseArgs(process.argv.slice(2)));
	console.log(JSON.stringify({ ok: true, out: result.outPath, entries: result.doc.entries.length }));
}
