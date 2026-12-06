import type {
	LiteratureTranslateMode,
	LiteratureTranslateTerm,
	VaultNoteView,
	VaultOverviewView,
} from "@drone/shared";
import { getPi } from "../../api";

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
	totalPages?: number;
	pinned?: boolean;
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
	const existing = readRecentPapers();
	const prevMatch = existing.find((item) => item.path === paper.path);
	const merged: RecentPaper = {
		...prevMatch,
		...paper,
		lastPage: paper.lastPage ?? prevMatch?.lastPage,
		totalPages: paper.totalPages ?? prevMatch?.totalPages,
		pinned: paper.pinned ?? prevMatch?.pinned,
	};
	const rest = existing.filter((item) => item.path !== paper.path);
	const next = [merged, ...rest].slice(0, MAX_RECENT);
	safeWriteJson(RECENT_KEY, next);
	return next;
}

export function removeRecentPaper(path: string): RecentPaper[] {
	const next = readRecentPapers().filter((item) => item.path !== path);
	safeWriteJson(RECENT_KEY, next);
	return next;
}

export function togglePinRecentPaper(path: string): RecentPaper[] {
	const next = readRecentPapers().map((item) =>
		item.path === path ? { ...item, pinned: !item.pinned } : item,
	);
	safeWriteJson(RECENT_KEY, next);
	return next;
}

export function updateRecentPaperProgress(
	path: string,
	lastPage: number,
	totalPages?: number | null,
): RecentPaper[] {
	const existing = readRecentPapers();
	let changed = false;
	const next = existing.map((item) => {
		if (item.path !== path) return item;
		const nextTotal = totalPages ?? item.totalPages;
		if (item.lastPage === lastPage && item.totalPages === nextTotal) return item;
		changed = true;
		return { ...item, lastPage, totalPages: nextTotal };
	});
	if (changed) safeWriteJson(RECENT_KEY, next);
	return next;
}

export function readTrailCount(path: string): number {
	return readPinnedNotes(path).length + readCompanionAnchors(path).length;
}

export interface BookshelfItem {
	path: string;
	title: string;
	ext: "PDF" | "MD";
	source: "recent" | "vault";
	lastOpenedAt?: number;
	lastPage?: number;
	totalPages?: number;
	pinned?: boolean;
	cwd?: string;
	trailCount: number;
}

function isVaultLiteratureNote(note: VaultNoteView): boolean {
	const ext = detectLiteratureExt(note.path);
	if (!ext) return false;
	if (ext === "PDF") return true;
	const kind = (note.kind ?? "").trim().toLowerCase();
	return kind === "paper" || kind === "literature" || /(?:^|\/)(?:papers|literature)\//i.test(note.path);
}

function joinVaultPath(root: string | null, notePath: string): string {
	if (!root || notePath.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(notePath)) return notePath;
	return `${root.replace(/\/+$/, "")}/${notePath.replace(/^\/+/, "")}`;
}

export async function fetchVaultLiterature(cwd: string | null): Promise<BookshelfItem[]> {
	const pi = getPi();
	if (typeof pi?.knowledgeRead !== "function") return [];
	try {
		const overview = (await pi.knowledgeRead({
			query: "overview",
			...(cwd ? { cwd } : {}),
		})) as VaultOverviewView | null;
		if (!overview?.binding || !Array.isArray(overview.recentNotes)) return [];
		const cfg =
			typeof pi.getKnowledgeVaultConfig === "function"
				? await pi.getKnowledgeVaultConfig().catch(() => null)
				: null;
		const vaultRoot =
			cfg?.enabled && typeof cfg.vault === "string" && cfg.vault.trim() ? cfg.vault.trim() : null;
		const items: BookshelfItem[] = [];
		for (const note of overview.recentNotes) {
			if (!note?.path || !isVaultLiteratureNote(note)) continue;
			const fullPath = joinVaultPath(vaultRoot, note.path);
			const ext = detectLiteratureExt(fullPath);
			if (!ext) continue;
			items.push({
				path: fullPath,
				title: derivePaperTitle(fullPath, note.title),
				ext,
				source: "vault",
				lastOpenedAt: note.updatedAt,
				cwd: vaultRoot ?? cwd ?? undefined,
				trailCount: readTrailCount(fullPath),
			});
		}
		return items;
	} catch {
		return [];
	}
}

export function mergeBookshelfItems(
	recent: readonly RecentPaper[],
	vaultItems: readonly BookshelfItem[],
): BookshelfItem[] {
	const seen = new Set<string>();
	const merged: BookshelfItem[] = [];
	for (const item of recent) {
		seen.add(item.path);
		merged.push({ ...item, source: "recent", trailCount: readTrailCount(item.path) });
	}
	for (const item of vaultItems) {
		if (!seen.has(item.path)) {
			seen.add(item.path);
			merged.push(item);
		}
	}
	return merged.sort(
		(a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0),
	);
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
