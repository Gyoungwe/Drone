import type { MemoryEntryRef, MemoryEntryView, MemoryRevisionView } from "@drone/shared";
import type { MessageKey } from "../../i18n";

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

export type LayerFilter = "all" | "project" | "global";
/** 作者筛选：全部 / 你 / 系统 / 早期记录 / 某个 bot（`bot:<id>`）。 */
export type AuthorFilter = "all" | "user" | "system" | "legacy" | `bot:${string}`;
export type ClaimFilter = "all" | "fact" | "judgment" | "unset";

export interface MemoryFilters {
	layer: LayerFilter;
	author: AuthorFilter;
	claim: ClaimFilter;
}

export const NO_FILTERS: MemoryFilters = { layer: "all", author: "all", claim: "all" };

export function authorFilterOf(entry: Pick<MemoryEntryView, "authorKind" | "botId">): AuthorFilter {
	return entry.authorKind === "bot" ? `bot:${entry.botId ?? ""}` : entry.authorKind;
}

export function matchesFilters(entry: MemoryEntryView, filters: MemoryFilters): boolean {
	if (filters.layer !== "all" && entry.layer !== filters.layer) return false;
	if (filters.author !== "all" && authorFilterOf(entry) !== filters.author) return false;
	if (filters.claim === "all") return true;
	return filters.claim === "unset" ? entry.claim === null : entry.claim === filters.claim;
}

/** 条目与改动记录共用的键：层 + 种类 + 文件名 / 观察编号。 */
export function refKey(ref: MemoryEntryRef): string {
	return `${ref.layer}:${ref.kind}:${ref.kind === "file" ? ref.file : String(ref.id)}`;
}

export function revisionKey(revision: Pick<MemoryRevisionView, "layer" | "entryKind" | "entryRef">): string {
	return `${revision.layer}:${revision.entryKind}:${revision.entryRef}`;
}

/** 记忆宿主接口抛出的稳定错误码（backend `memory/undo.ts`、`memory/author.ts`、`memory/ledger.ts`）。 */
export const MEMORY_ERROR_CODES = [
	"memory-not-yours",
	"memory-undo-user-only",
	"memory-revision-not-found",
	"memory-not-undoable",
	"memory-changed-since",
	"memory-clear-user-only",
	"memory-clear-needs-confirm",
	"project-layer-unavailable",
	"global-layer-unavailable",
] as const;

/** 错误 → 人话；不认识的码不显示原文，只说没成功。 */
export function memoryErrorText(t: Translate, error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const code = MEMORY_ERROR_CODES.find((item) => message.includes(`${item}:`));
	if (code) return t(`memoryPage.errors.${code}`);
	if (/\bnot found\b/u.test(message)) return t("memoryPage.errors.notFound");
	if (/\bturned off\b/u.test(message)) return t("memoryPage.errors.turnedOff");
	return t("memoryPage.errors.unknown");
}

/** 改动记录里「清空」的条数（汇总是 JSON：{"cleared":12}）。 */
export function clearedCount(revision: MemoryRevisionView): number {
	try {
		const parsed: unknown = JSON.parse(revision.summary ?? "{}");
		const cleared = (parsed as { cleared?: unknown }).cleared;
		return typeof cleared === "number" ? cleared : 0;
	} catch {
		return 0;
	}
}

export function notUndoableText(t: Translate, revision: MemoryRevisionView): string {
	const reason = revision.notUndoableReason;
	return reason === "before-too-large" || reason === "clear-not-undoable"
		? t(`memoryPage.history.reason.${reason}`)
		: t("memoryPage.history.reason.other");
}
