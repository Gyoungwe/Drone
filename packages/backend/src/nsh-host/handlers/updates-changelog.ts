import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
	UpdateChangelogEntry,
	UpdateChannel,
	UpdateCheckResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { atomicWriteFileSync } from "../../atomic-write";
import { compareSemver, fetchAllowlistedBytes, type UpdateFetch } from "../nsh-updater";
import { DEFAULT_LATEST_DOWNLOAD_BASE_URL, DEFAULT_ROLLING_DOWNLOAD_BASE_URL } from "../nsh-updater-release";
import type { HotSlotsState } from "../nsh-updater-slots";
import { readRunningSlotInfo } from "../nsh-updater-staged";

export const MAX_CHANGELOG_BYTES = 256 * 1024;
export const CHANGELOG_TIMEOUT_MS = 8_000;
const MAX_CHANGELOG_ENTRIES = 30;
const MAX_ENTRY_TEXT_BYTES = 8 * 1024;
const MAX_MERGED_BYTES = 32 * 1024;
const MAX_ROLLING_DISPLAY = 10;
const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function truncateUtf8(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let out = text;
	while (out.length > 0 && Buffer.byteLength(out, "utf8") > maxBytes) {
		out = out.slice(0, Math.max(0, out.length - Math.ceil((Buffer.byteLength(out, "utf8") - maxBytes) / 2)));
	}
	return out.trimEnd();
}

/** Remove `<tag>...</tag>` blocks for dangerous containers linearly (ReDoS-safe). */
function stripDangerousBlocks(input: string): string {
	let text = input;
	for (const tag of ["script", "style", "iframe", "object", "embed"]) {
		const openNeedle = `<${tag}`;
		const closeNeedle = `</${tag}`;
		for (let pass = 0; pass < 16; pass += 1) {
			const lower = text.toLowerCase();
			const start = lower.indexOf(openNeedle);
			if (start === -1) break;
			const closeIdx = lower.indexOf(closeNeedle, start + openNeedle.length);
			if (closeIdx === -1) {
				const openEnd = text.indexOf(">", start + openNeedle.length);
				const cutEnd = openEnd !== -1 ? openEnd + 1 : text.length;
				text = text.slice(0, start) + text.slice(cutEnd);
				continue;
			}
			const closeEnd = text.indexOf(">", closeIdx + closeNeedle.length);
			text = closeEnd === -1 ? text.slice(0, start) : text.slice(0, start) + text.slice(closeEnd + 1);
		}
	}
	return text;
}

/** Strip raw HTML tags iteratively to a fixed point so nested constructs like `<<script>script>` cannot survive. */
function stripHtmlTagsFixedPoint(input: string): string {
	let prev = input;
	for (let pass = 0; pass < 6; pass += 1) {
		let next = "";
		let i = 0;
		while (i < prev.length) {
			if (prev[i] === "<") {
				const close = prev.indexOf(">", i + 1);
				if (close !== -1) {
					const inner = prev.slice(i + 1, close);
					if (/^[!/a-zA-Z?]/.test(inner.trimStart())) {
						i = close + 1;
						continue;
					}
				}
			}
			next += prev[i];
			i += 1;
		}
		if (next === prev) return next;
		prev = next;
	}
	return prev;
}

/** Neutralize markdown links whose href is not strictly `https://` (linear scan, ReDoS-safe). */
function sanitizeMarkdownLinks(input: string): string {
	let out = "";
	let i = 0;
	while (i < input.length) {
		if (input[i] === "[") {
			const closeBracket = input.indexOf("]", i + 1);
			if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
				const closeParen = input.indexOf(")", closeBracket + 2);
				if (closeParen !== -1) {
					const label = input.slice(i + 1, closeBracket);
					const rawHref = input.slice(closeBracket + 2, closeParen).trim();
					const href = rawHref.split(/\s+/)[0] ?? "";
					const safe = /^https:\/\/[^\s<>"]+$/i.test(href);
					out += safe ? `[${label}](${href})` : label;
					i = closeParen + 1;
					continue;
				}
			}
		}
		out += input[i];
		i += 1;
	}
	return out;
}

/**
 * Idempotently sanitizes untrusted changelog Markdown for read-only display:
 * strips raw HTML tags/blocks and non-`https://` link protocols without catastrophic regexes.
 */
export function sanitizeChangelogMarkdown(raw: string): string {
	const normalized = String(raw ?? "")
		.replaceAll("\r\n", "\n")
		.replaceAll("\r", "\n")
		.replaceAll("\0", "");
	const withoutBlocks = stripDangerousBlocks(normalized);
	const withoutTags = stripHtmlTagsFixedPoint(withoutBlocks);
	const safeLinks = sanitizeMarkdownLinks(withoutTags);
	const withoutUnsafeSchemes = safeLinks.replaceAll(/\b(?:javascript|vbscript|data|file):/gi, "");
	return truncateUtf8(withoutUnsafeSchemes.trim(), MAX_ENTRY_TEXT_BYTES);
}

function safeParseJsonNoProto(rawText: string): unknown {
	return JSON.parse(rawText, (key, value) => (UNSAFE_JSON_KEYS.has(key) ? undefined : value));
}

function normalizeEntry(raw: unknown, channel: UpdateChannel): UpdateChangelogEntry | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	const version = typeof rec.version === "string" ? rec.version.trim().replace(/^v/, "") : "";
	if (!version) return null;
	try {
		compareSemver(version, "0.0.0");
	} catch {
		return null;
	}
	const seq =
		typeof rec.seq === "number" && Number.isSafeInteger(rec.seq) && rec.seq >= 0 ? rec.seq : undefined;
	const commitSha = typeof rec.commitSha === "string" ? rec.commitSha.trim().slice(0, 64) : undefined;
	const publishedAt = typeof rec.publishedAt === "string" ? rec.publishedAt.trim().slice(0, 40) : "";
	const rawZh =
		typeof rec.notesZh === "string" ? rec.notesZh : typeof rec.notes === "string" ? rec.notes : "";
	const rawEn = typeof rec.notesEn === "string" ? rec.notesEn : rawZh;
	return {
		version,
		...(seq !== undefined ? { seq } : {}),
		...(commitSha ? { commitSha } : {}),
		publishedAt,
		notesZh: sanitizeChangelogMarkdown(rawZh),
		notesEn: sanitizeChangelogMarkdown(rawEn),
		isRolling: rec.isRolling === true || channel === "rolling",
	};
}

export function parseChangelogPayload(rawText: string, channel: UpdateChannel): UpdateChangelogEntry[] {
	if (Buffer.byteLength(rawText, "utf8") > MAX_CHANGELOG_BYTES) return [];
	let parsed: unknown;
	try {
		parsed = safeParseJsonNoProto(rawText);
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
	const rawEntries = (parsed as { entries?: unknown }).entries;
	if (!Array.isArray(rawEntries)) return [];
	const entries: UpdateChangelogEntry[] = [];
	for (const item of rawEntries.slice(0, MAX_CHANGELOG_ENTRIES)) {
		const normalized = normalizeEntry(item, channel);
		if (normalized) entries.push(normalized);
	}
	return entries;
}

function formatDateShort(iso: string): string {
	return /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : "";
}

function formatEntryBlock(entry: UpdateChangelogEntry, channel: UpdateChannel, lang: "zh" | "en"): string {
	const date = formatDateShort(entry.publishedAt);
	const seqPart = channel === "rolling" && entry.seq ? ` (#${entry.seq})` : "";
	const datePart = date ? (lang === "zh" ? `（${date}）` : ` (${date})`) : "";
	const body = (lang === "zh" ? entry.notesZh || entry.notesEn : entry.notesEn || entry.notesZh).trim();
	const heading = `#### v${entry.version}${seqPart}${datePart}`;
	return body ? `${heading}\n${body}` : heading;
}

export interface NotesSinceResult {
	readonly markdown: string;
	readonly entries: readonly UpdateChangelogEntry[];
	readonly totalMatched: number;
}

/**
 * Merges sanitized release notes strictly between `(fromVersion, fromSeq)` and `(toVersion, toSeq)`.
 * Stable sorts descending by semver; Rolling sorts descending by seq (max 10 shown + folded count).
 */
export function notesSince(
	entries: readonly UpdateChangelogEntry[],
	fromVersion: string,
	fromSeq: number,
	toVersion: string,
	toSeq: number,
	channel: UpdateChannel,
	lang: "zh" | "en",
): NotesSinceResult {
	const matched = entries.filter((entry) => {
		if (channel === "rolling") {
			const seq = entry.seq ?? 0;
			return seq > fromSeq && (toSeq <= 0 || seq <= toSeq);
		}
		try {
			return compareSemver(entry.version, fromVersion) > 0 && compareSemver(entry.version, toVersion) <= 0;
		} catch {
			return false;
		}
	});
	matched.sort((a, b) => {
		if (channel === "rolling") return (b.seq ?? 0) - (a.seq ?? 0);
		try {
			const cmp = compareSemver(b.version, a.version);
			if (cmp !== 0) return cmp;
		} catch {
			// Fall back to seq descending.
		}
		return (b.seq ?? 0) - (a.seq ?? 0);
	});
	const totalMatched = matched.length;
	const displayed = channel === "rolling" ? matched.slice(0, MAX_ROLLING_DISPLAY) : matched;
	const blocks = displayed.map((entry) => formatEntryBlock(entry, channel, lang));
	if (channel === "rolling" && totalMatched > MAX_ROLLING_DISPLAY) {
		const extra = totalMatched - MAX_ROLLING_DISPLAY;
		blocks.push(
			lang === "zh" ? `_以及更早的 ${extra} 次滚动更新_` : `_Plus ${extra} earlier rolling updates_`,
		);
	}
	return {
		markdown: truncateUtf8(blocks.join("\n\n").trim(), MAX_MERGED_BYTES),
		entries: displayed,
		totalMatched,
	};
}

export function resolveChangelogCachePath(slotsDir: string, channel: UpdateChannel): string {
	return join(slotsDir, `changelog-cache-${channel}.json`);
}

function readCachedChangelog(slotsDir: string, channel: UpdateChannel): UpdateChangelogEntry[] {
	const filePath = resolveChangelogCachePath(slotsDir, channel);
	try {
		const st = lstatSync(filePath);
		if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CHANGELOG_BYTES) return [];
		return parseChangelogPayload(readFileSync(filePath, "utf8"), channel);
	} catch {
		return [];
	}
}

function writeCachedChangelog(
	slotsDir: string,
	channel: UpdateChannel,
	entries: readonly UpdateChangelogEntry[],
): void {
	const filePath = resolveChangelogCachePath(slotsDir, channel);
	try {
		const payload = `${JSON.stringify({ schemaVersion: 1, channel, entries }, null, 2)}\n`;
		if (Buffer.byteLength(payload, "utf8") > MAX_CHANGELOG_BYTES) return;
		atomicWriteFileSync(filePath, payload, { mode: 0o600, dirMode: 0o700 });
	} catch {
		// Best-effort cache write; never block update checks.
	}
}

export async function fetchChangelogEntries(params: {
	readonly slotsDir: string;
	readonly channel: UpdateChannel;
	readonly env: NodeJS.ProcessEnv;
	readonly fetchImpl?: UpdateFetch;
	readonly loopbackBaseUrl?: string;
	readonly signal?: AbortSignal;
}): Promise<UpdateChangelogEntry[]> {
	const filename = params.channel === "rolling" ? "hot-changelog.json" : "release-notes.json";
	const baseUrl = params.loopbackBaseUrl
		? params.loopbackBaseUrl.replace(/\/+$/, "")
		: params.channel === "rolling"
			? DEFAULT_ROLLING_DOWNLOAD_BASE_URL
			: DEFAULT_LATEST_DOWNLOAD_BASE_URL;
	try {
		const bytes = await fetchAllowlistedBytes(`${baseUrl}/${filename}`, {
			fetchImpl: params.fetchImpl,
			timeoutMs: CHANGELOG_TIMEOUT_MS,
			stallTimeoutMs: CHANGELOG_TIMEOUT_MS,
			maxBytes: MAX_CHANGELOG_BYTES,
			allowLoopbackBaseUrl: params.loopbackBaseUrl,
			env: params.env,
			signal: params.signal,
		});
		const entries = parseChangelogPayload(bytes.toString("utf8"), params.channel);
		if (entries.length > 0) writeCachedChangelog(params.slotsDir, params.channel, entries);
		return entries;
	} catch {
		return readCachedChangelog(params.slotsDir, params.channel);
	}
}

export async function enrichCheckWithChangelog(params: {
	readonly baseResult: UpdateCheckResult;
	readonly slotsDir: string;
	readonly shellVersion: string;
	readonly state: HotSlotsState;
	readonly channel: UpdateChannel;
	readonly env: NodeJS.ProcessEnv;
	readonly fetchImpl?: UpdateFetch;
	readonly loopbackBaseUrl?: string;
	readonly releaseNotes: string;
	readonly toSeq: number;
	readonly signal?: AbortSignal;
}): Promise<UpdateCheckResult> {
	const running = readRunningSlotInfo(params.slotsDir, params.shellVersion, params.state, params.env);
	const entries = await fetchChangelogEntries({
		slotsDir: params.slotsDir,
		channel: params.channel,
		env: params.env,
		fetchImpl: params.fetchImpl,
		loopbackBaseUrl: params.loopbackBaseUrl,
		signal: params.signal,
	});
	const { runningVersion: fv, runningSeq: fs } = running;
	const toV = params.baseResult.latestVersion;
	const zh = notesSince(entries, fv, fs, toV, params.toSeq, params.channel, "zh");
	const en = notesSince(entries, fv, fs, toV, params.toSeq, params.channel, "en");
	const fallback = sanitizeChangelogMarkdown(params.releaseNotes);
	return {
		...params.baseResult,
		notesZh: zh.markdown || fallback,
		notesEn: en.markdown || fallback,
		changelogMarkdown: zh.markdown || en.markdown || fallback,
		...(zh.entries.length > 0 ? { changelogEntries: zh.entries } : {}),
	};
}
