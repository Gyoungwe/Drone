import type {
	BotSummary,
	MemoryCreateInput,
	MemoryEditPatch,
	MemoryEntries,
	MemoryEntryRef,
	MemoryEntryView,
	MemoryUndoTarget,
} from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { cleanBotText } from "../bots/BotText";
import { memoryErrorText } from "./memory-format";

/** 改动后的提示条：文字 + 可点的撤销（没有改动记录时为空，并说明没法撤销）。 */
export interface MemoryNotice {
	text: string;
	/** 撤销这次改动（文件型走 pi-core 记录，观察走宿主记录）；没有记录时为空。 */
	undo: MemoryUndoTarget | null;
	/** 改动成功但没留下改动记录（没法撤销）。 */
	noRecord: boolean;
}

function undoTarget(ref: MemoryEntryRef, revisionId: number | undefined): MemoryUndoTarget | null {
	if (revisionId === undefined) return null;
	return ref.kind === "file"
		? { kind: "file", layer: ref.layer, revisionId }
		: { kind: "observation", revisionId };
}

/** 两层条目、名册（bot 作者的名字与形象）。 */
function useMemoryData(cwd: string | null) {
	const t = useT();
	const [entries, setEntries] = useState<MemoryEntries | null>(null);
	const [bots, setBots] = useState<BotSummary[]>([]);
	const [loadError, setLoadError] = useState<string | null>(null);

	const reload = useCallback(async (): Promise<void> => {
		setLoadError(null);
		try {
			setEntries(await getPi().memoryEntries(cwd));
		} catch (error) {
			setLoadError(memoryErrorText(t, error));
		}
	}, [cwd, t]);

	useEffect(() => {
		setEntries(null);
		void reload();
		// 名册读不出来时 bot 作者只显示编号，不影响记忆本身
		void getPi()
			.listBots({})
			.then(setBots, () => setBots([]));
	}, [reload]);

	return { entries, bots, loadError, reload };
}

/** 记忆页的数据与操作：记 / 改 / 删 / 撤销 / 清空；每次改动后给出可点的撤销。 */
export function useMemoryPage(cwd: string | null) {
	const t = useT();
	const data = useMemoryData(cwd);
	const [actionError, setActionError] = useState<string | null>(null);
	const [notice, setNotice] = useState<MemoryNotice | null>(null);
	const [busy, setBusy] = useState(false);
	const { reload } = data;

	/** 执行一次改动；先收起上一次的提示条（失败时不留着旧的「已撤销」），失败时显示人话并重读。 */
	const run = async (action: () => Promise<MemoryNotice>): Promise<boolean> => {
		setBusy(true);
		setActionError(null);
		setNotice(null);
		try {
			setNotice(await action());
			return true;
		} catch (error) {
			setActionError(memoryErrorText(t, error));
			await reload();
			return false;
		} finally {
			setBusy(false);
		}
	};
	type Done = "created" | "edited" | "deleted";
	const changed = (done: Done, title: string, ref: MemoryEntryRef, revisionId?: number): MemoryNotice => {
		const undo = undoTarget(ref, revisionId);
		const text = t(`memoryPage.toast.${done}`, { title: cleanBotText(title, true) });
		return { text, undo, noRecord: undo === null };
	};

	return {
		...data,
		actionError,
		notice,
		busy,
		dismiss: () => setNotice(null),
		create: (input: MemoryCreateInput) =>
			run(async () => {
				const { ref, revisionId } = await getPi().memoryCreate(cwd, input);
				await reload();
				return changed("created", input.title, ref, revisionId);
			}),
		edit: (entry: MemoryEntryView, patch: MemoryEditPatch) =>
			run(async () => {
				const { revisionId } = await getPi().memoryEdit(cwd, entry.ref, patch);
				await reload();
				return changed("edited", patch.title ?? entry.title, entry.ref, revisionId);
			}),
		remove: (entry: MemoryEntryView) =>
			run(async () => {
				const { revisionId } = await getPi().memoryDelete(cwd, entry.ref);
				await reload();
				return changed("deleted", entry.title, entry.ref, revisionId);
			}),
		undo: (target: MemoryUndoTarget) =>
			run(async () => {
				await getPi().memoryUndo(cwd, target);
				await reload();
				return { text: t("memoryPage.toast.undone"), undo: null, noRecord: false };
			}),
		clear: (projectDir: string) =>
			run(async () => {
				const { cleared } = await getPi().memoryClearProject(projectDir, { confirm: true });
				await reload();
				return { text: t("memoryPage.clear.done", { count: cleared }), undo: null, noRecord: false };
			}),
	};
}
