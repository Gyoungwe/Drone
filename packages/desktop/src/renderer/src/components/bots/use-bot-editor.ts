import type { BotDetail } from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import type { BotDetailAction } from "./BotDetailPane";
import type { BotFormMode } from "./BotEditForm";
import { botErrorText } from "./bot-errors";

interface BotEditorState {
	mode: BotFormMode;
	detail: BotDetail | null;
}

/**
 * Bot 页的编辑流程：打开表单时记下触发按钮，关闭（取消 / Esc / 保存 / 删除）后把焦点还给它；
 * 保存、复制、删除后刷新名册并选中对应的 bot。
 */
export function useBotEditor(cwd: string | null) {
	const t = useT();
	const [editor, setEditor] = useState<BotEditorState | null>(null);
	const [error, setError] = useState<string | null>(null);
	const trigger = useRef<HTMLElement | null>(null);
	const [restoreFocus, setRestoreFocus] = useState(0);
	const reload = useCallback(() => useBotsStore.getState().load(cwd), [cwd]);

	useEffect(() => {
		if (restoreFocus > 0) trigger.current?.focus();
	}, [restoreFocus]);

	const open = useCallback((next: BotEditorState, from: HTMLElement | null) => {
		trigger.current = from;
		setError(null);
		setEditor(next);
	}, []);
	const close = useCallback(() => {
		setEditor(null);
		setRestoreFocus((n) => n + 1);
	}, []);
	const copy = useCallback(
		async (detail: BotDetail) => {
			try {
				const copied = await getPi().copyBuiltinBot(detail.id);
				await reload();
				useBotsStore.getState().select(copied.id);
				setEditor({ mode: "edit", detail: copied });
			} catch (err) {
				setError(botErrorText(t, err));
			}
		},
		[reload, t],
	);
	const onAction = useCallback(
		(action: BotDetailAction, detail: BotDetail, from: HTMLElement) => {
			if (action === "copy") {
				trigger.current = from;
				void copy(detail);
				return;
			}
			open({ mode: action, detail }, from);
		},
		[copy, open],
	);
	const onSaved = useCallback(
		async (saved: BotDetail) => {
			await reload();
			useBotsStore.getState().select(saved.id);
			close();
		},
		[reload, close],
	);
	const onDeleted = useCallback(async () => {
		await reload();
		close();
	}, [reload, close]);

	return { editor, error, open, close, copy, onAction, onSaved, onDeleted, reload };
}
