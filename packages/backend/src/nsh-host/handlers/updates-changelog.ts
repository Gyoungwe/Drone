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
import { sanitizeChangelogMarkdown, truncateUtf8 } from "./updates-changelog-sanitize";
import { firstNonEmpty } from "./updates-policy";

export { sanitizeChangelogMarkdown } from "./updates-changelog-sanitize";

export const MAX_CHANGELOG_BYTES = 256 * 1024;
export const CHANGELOG_TIMEOUT_MS = 8_000;
const MAX_CHANGELOG_ENTRIES = 30;
const MAX_MERGED_BYTES = 32 * 1024;
const MAX_ROLLING_DISPLAY = 10;
const UNSAFE_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PLACEHOLDER_ZH = "常规稳定性维护与底层依赖优化";
const PLACEHOLDER_EN = "Routine stability improvements and maintenance";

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

function formatEntryBlock(entry: UpdateChangelogEntry, channel: UpdateChannel, lang: "zh" | "en"): string {
	const date = /^\d{4}-\d{2}-\d{2}/.test(entry.publishedAt) ? entry.publishedAt.slice(0, 10) : "";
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
			if (!(seq > fromSeq && (toSeq <= 0 || seq <= toSeq))) return false;
			try {
				if (compareSemver(entry.version, fromVersion) < 0) return false;
				return toSeq > 0 || !toVersion || compareSemver(entry.version, toVersion) <= 0;
			} catch {
				return false;
			}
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

function isPlaceholderRollingEntry(entry: UpdateChangelogEntry): boolean {
	const zh = entry.notesZh.trim();
	const en = entry.notesEn.trim();
	const zhPlaceholder = !zh || zh === PLACEHOLDER_ZH;
	const enPlaceholder = !en || en === PLACEHOLDER_EN;
	return zhPlaceholder && enPlaceholder;
}

function mergeCrossReleaseChangelog(
	stableEntries: readonly UpdateChangelogEntry[],
	rollingMatched: readonly UpdateChangelogEntry[],
	lang: "zh" | "en",
): { readonly markdown: string; readonly entries: readonly UpdateChangelogEntry[] } {
	const maxStableVersion = stableEntries[0]?.version ?? null;
	const seenBodies = new Set(stableEntries.map((e) => `${e.notesZh.trim()}\u0000${e.notesEn.trim()}`));
	const filteredRolling = rollingMatched.filter((entry) => {
		if (isPlaceholderRollingEntry(entry)) return false;
		if (maxStableVersion) {
			try {
				if (compareSemver(entry.version, maxStableVersion) < 0) return false;
			} catch {
				return false;
			}
		}
		const key = `${entry.notesZh.trim()}\u0000${entry.notesEn.trim()}`;
		if (seenBodies.has(key)) return false;
		seenBodies.add(key);
		return true;
	});
	const combined = [...stableEntries, ...filteredRolling];
	const blocks = [
		...stableEntries.map((e) => formatEntryBlock(e, "stable", lang)),
		...filteredRolling.map((e) => formatEntryBlock(e, "rolling", lang)),
	];
	return {
		markdown: truncateUtf8(blocks.join("\n\n").trim(), MAX_MERGED_BYTES),
		entries: combined,
	};
}

function isCrossStableUpgrade(baseResult: UpdateCheckResult, fromVersion: string): boolean {
	if (baseResult.shellUpgradeRequired) return true;
	try {
		return compareSemver(baseResult.latestVersion, fromVersion) > 0;
	} catch {
		return false;
	}
}

export async function enrichCheckWithChangelog(params: {
	readonly baseResult: UpdateCheckResult;
	readonly slotsDir: string;
	readonly shellVersion: string;
	readonly state: HotSlotsState;
	readonly channel: UpdateChannel;
	readonly env: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly fetchImpl?: UpdateFetch;
	readonly loopbackBaseUrl?: string;
	readonly releaseNotes: string;
	readonly toSeq: number;
	readonly signal?: AbortSignal;
}): Promise<UpdateCheckResult> {
	const running = readRunningSlotInfo(
		params.slotsDir,
		params.shellVersion,
		params.state,
		params.env,
		params.platform,
	);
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
	if (params.channel === "rolling" && isCrossStableUpgrade(params.baseResult, fv)) {
		const stableRaw = await fetchChangelogEntries({
			slotsDir: params.slotsDir,
			channel: "stable",
			env: params.env,
			fetchImpl: params.fetchImpl,
			loopbackBaseUrl: params.loopbackBaseUrl,
			signal: params.signal,
		}).catch(() => []);
		const stableZh = notesSince(stableRaw, fv, 0, toV, 0, "stable", "zh");
		if (stableZh.entries.length > 0) {
			const mergedZh = mergeCrossReleaseChangelog(stableZh.entries, zh.entries, "zh");
			const mergedEn = mergeCrossReleaseChangelog(stableZh.entries, en.entries, "en");
			return {
				...params.baseResult,
				notesZh: firstNonEmpty(mergedZh.markdown, fallback),
				notesEn: firstNonEmpty(mergedEn.markdown, fallback),
				changelogMarkdown: firstNonEmpty(mergedZh.markdown, mergedEn.markdown, fallback),
				changelogEntries: mergedZh.entries,
			};
		}
	}
	return {
		...params.baseResult,
		notesZh: firstNonEmpty(zh.markdown, fallback),
		notesEn: firstNonEmpty(en.markdown, fallback),
		changelogMarkdown: firstNonEmpty(zh.markdown, en.markdown, fallback),
		...(zh.entries.length > 0 ? { changelogEntries: zh.entries } : {}),
	};
}
