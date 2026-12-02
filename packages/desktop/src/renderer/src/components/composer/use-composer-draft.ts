import type { ImageInput } from "@drone/shared";
import { EMPTY_DRAFT, NEW_SESSION_DRAFT_KEY, useDraftStore } from "../../stores/drafts";

type Updater<T> = T | ((prev: T) => T);

const apply = <T>(updater: Updater<T>, prev: T): T =>
	typeof updater === "function" ? (updater as (p: T) => T)(prev) : updater;

/**
 * 输入框草稿（文本 / 图片 / 命令胶囊 / @ 子智能体 / @ 文件 / 引用）按会话持久：
 * 切换会话、空态 ↔ 列表态换输入框实例都不丢、不串会话。
 */
export function useComposerDraft(activeSessionId: string | null) {
	const draftKey = activeSessionId ?? NEW_SESSION_DRAFT_KEY;
	const draft = useDraftStore((s) => s.bySession[draftKey] ?? EMPTY_DRAFT);
	const updateDraft = useDraftStore((s) => s.updateDraft);
	return {
		...draft,
		setText: (updater: Updater<string>) =>
			updateDraft(draftKey, (d) => ({ ...d, text: apply(updater, d.text) })),
		setImages: (updater: Updater<ImageInput[]>) =>
			updateDraft(draftKey, (d) => ({ ...d, images: apply(updater, d.images) })),
		setSlashCommand: (command: string | null) =>
			updateDraft(draftKey, (d) => ({ ...d, slashCommand: command })),
		setSubagent: (agent: string | null) => updateDraft(draftKey, (d) => ({ ...d, subagent: agent })),
		setAttachments: (updater: Updater<string[]>) =>
			updateDraft(draftKey, (d) => ({ ...d, attachments: apply(updater, d.attachments) })),
		setQuotes: (updater: Updater<string[]>) =>
			updateDraft(draftKey, (d) => ({ ...d, quotes: apply(updater, d.quotes) })),
	};
}
