import type { LiteratureTranslateMode, LiteratureTranslateTerm } from "@drone/shared";

const RECENT_KEY = "drone:v2:lit:recent";
const NOTES_KEY = "drone:v2:lit:notes";
const AUTO_TRANSLATE_KEY = "drone:v2:lit:auto-translate";
const ANCHORS_KEY = "drone:v2:lit:companion-anchors";
export const HIGHLIGHT_ON_TRANSLATE_KEY = "drone.v2.lit.highlightOnTranslate";
const MAX_RECENT = 20;

export interface RecentPaper {
	path: string;
	title: string;
	ext: "PDF" | "MD";
	lastOpenedAt: number;
	lastPage?: number;
	cwd?: string;
}

export interface PinnedTranslationNote {
	id: string;
	path: string;
	pageOrRange: string;
	mode: LiteratureTranslateMode;
	sourceText: string;
	translation: string;
	terms: LiteratureTranslateTerm[];
	modelUsed: string;
	createdAt: number;
	/** 仅内存态：翻译中 / 失败的阅读足迹卡片，不落盘。 */
	status?: "pending" | "error";
	error?: string;
}

/** 一轮蜻蜓伴读的原文锚点：随阅读足迹按时间排列，可跳回原文。 */
export interface CompanionAnchor {
	id: string;
	path: string;
	createdAt: number;
	pageOrRange: string;
	sourceText: string;
	/** 提问摘要（指令或追问原文，截断）。 */
	prompt: string;
	/** 实际发送给伴读会话的完整文本，用于与会话用户消息对位。 */
	promptText: string;
}

function safeReadJson<T>(key: string, fallback: T): T {
	try {
		if (typeof localStorage === "undefined") return fallback;
		const raw = localStorage.getItem(key);
		return raw ? (JSON.parse(raw) as T) : fallback;
	} catch {
		return fallback;
	}
}

function safeWriteJson(key: string, value: unknown): void {
	try {
		if (typeof localStorage !== "undefined") localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// ignore quota/private mode errors
	}
}

export function detectLiteratureExt(filePath: string): "PDF" | "MD" | null {
	const clean = filePath.split("#")[0]?.split("?")[0]?.toLowerCase() ?? "";
	if (clean.endsWith(".pdf")) return "PDF";
	if (clean.endsWith(".md") || clean.endsWith(".markdown")) return "MD";
	return null;
}

export function derivePaperTitle(filePath: string, explicitTitle?: string): string {
	const trimmed = explicitTitle?.trim();
	if (trimmed) return trimmed;
	const base = filePath.split(/[/\\]/).pop() ?? filePath;
	return base.replace(/\.(pdf|md|markdown)$/i, "") || base;
}

export function readRecentPapers(): RecentPaper[] {
	const list = safeReadJson<unknown>(RECENT_KEY, []);
	return Array.isArray(list) ? (list as RecentPaper[]) : [];
}

export function recordRecentPaper(paper: RecentPaper): RecentPaper[] {
	const prev = readRecentPapers().filter((item) => item.path !== paper.path);
	const next = [paper, ...prev].slice(0, MAX_RECENT);
	safeWriteJson(RECENT_KEY, next);
	return next;
}

export function readPinnedNotes(path: string): PinnedTranslationNote[] {
	const map = safeReadJson<Record<string, PinnedTranslationNote[]>>(NOTES_KEY, {});
	const list = map[path];
	return Array.isArray(list) ? list : [];
}

export function savePinnedNotes(path: string, notes: PinnedTranslationNote[]): void {
	const map = safeReadJson<Record<string, PinnedTranslationNote[]>>(NOTES_KEY, {});
	map[path] = notes.filter((note) => !note.status);
	safeWriteJson(NOTES_KEY, map);
}

export function readCompanionAnchors(path: string): CompanionAnchor[] {
	const map = safeReadJson<Record<string, CompanionAnchor[]>>(ANCHORS_KEY, {});
	const list = map[path];
	return Array.isArray(list) ? list : [];
}

export function saveCompanionAnchors(path: string, anchors: CompanionAnchor[]): void {
	const map = safeReadJson<Record<string, CompanionAnchor[]>>(ANCHORS_KEY, {});
	map[path] = anchors;
	safeWriteJson(ANCHORS_KEY, map);
}

export function readBoolPref(key: string, fallback: boolean): boolean {
	try {
		if (typeof localStorage === "undefined") return fallback;
		const raw = localStorage.getItem(key);
		return raw === null ? fallback : raw === "1" || raw === "true";
	} catch {
		return fallback;
	}
}

export function writeBoolPref(key: string, enabled: boolean): void {
	try {
		if (typeof localStorage !== "undefined") localStorage.setItem(key, enabled ? "true" : "false");
	} catch {
		// ignore
	}
}

export function readAutoTranslatePref(): boolean {
	try {
		return typeof localStorage !== "undefined" && localStorage.getItem(AUTO_TRANSLATE_KEY) === "1";
	} catch {
		return false;
	}
}

export function writeAutoTranslatePref(enabled: boolean): void {
	try {
		if (typeof localStorage !== "undefined") localStorage.setItem(AUTO_TRANSLATE_KEY, enabled ? "1" : "0");
	} catch {
		// ignore
	}
}
