import type { BotDetail } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { type BotRow, useBotsStore } from "../../stores/bots";
import { pushToast } from "../../stores/toasts";
import { type BotPatch, saveBotPatch } from "./bot-actions";

const fail = (error: unknown) =>
	pushToast("error", "bots.v2.failed", String((error as Error)?.message ?? error));

/**
 * 选中行的详情与保存：切换选中时读详情（含 soul.md 正文）；save 把修改写回定义文件，
 * 自带的先复制成用户版（见 saveBotPatch），保存后选中新详情。失败用提示条报出，不吞错。
 */
export function useBotDetail(row: BotRow | null, cwd: string | null) {
	const [detail, setDetail] = useState<BotDetail | null>(null);
	const [saving, setSaving] = useState(false);
	const id = row?.bot.id;
	const rowCwd = row?.cwd;
	const digest = row?.bot.digest;

	// biome-ignore lint/correctness/useExhaustiveDependencies: digest 变了（文件被外部改过、或刚保存）就重读详情
	useEffect(() => {
		if (!id) {
			setDetail(null);
			return;
		}
		let stale = false;
		void getPi()
			.getBot({ id, ...(rowCwd ? { cwd: rowCwd } : {}) })
			.then((next) => {
				if (!stale) setDetail(next);
			})
			.catch(fail);
		return () => {
			stale = true;
		};
	}, [id, rowCwd, digest]);

	const save = useCallback(
		async (patch: BotPatch) => {
			if (!detail) return;
			setSaving(true);
			try {
				const saved = await saveBotPatch(detail, patch, cwd);
				setDetail(saved);
				useBotsStore.getState().select(saved.id);
			} catch (error) {
				fail(error);
			} finally {
				setSaving(false);
			}
		},
		[detail, cwd],
	);

	return { detail, setDetail, saving, save };
}
