import type { MemoryEntryRef, MemoryRevisionView } from "@drone/shared";
import type { MessageKey } from "../../i18n";

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/** 条目与改动记录共用的键：层 + 种类 + 文件名 / 观察编号。 */
export function refKey(ref: MemoryEntryRef): string {
	return `${ref.layer}:${ref.kind}:${ref.kind === "file" ? ref.file : String(ref.id)}`;
}

export function revisionKey(revision: Pick<MemoryRevisionView, "layer" | "entryKind" | "entryRef">): string {
	return `${revision.layer}:${revision.entryKind}:${revision.entryRef}`;
}

/** 记忆宿主接口抛出的稳定错误码（backend `memory/undo.ts`、`memory/author.ts`、`memory/ledger.ts`）。 */
const MEMORY_ERROR_CODES = [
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
