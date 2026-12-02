import type {
	BotSummary,
	MemoryCreateInput,
	MemoryEditPatch,
	MemoryEntries,
	MemoryEntryView,
	MemoryRevisionPage,
	MemoryRevisionView,
} from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { cleanBotText } from "../bots/BotText";
import { memoryErrorText, refKey, revisionKey } from "./memory-format";

const REVISION_PAGE = 30;

/** 改动后的提示条：文字 + 可点的撤销（没有改动记录时为空，并说明没法撤销）。 */
export interface MemoryNotice {
	text: string;
	revisionId: number | null;
	/** 改动成功但没留下改动记录（没法撤销）。 */
	noRecord: boolean;
}

/** 删除不返回改动记录编号：在最新一页里找这条目最近的一次删除。 */
function findDeleteRevision(items: MemoryRevisionView[], entry: MemoryEntryView): number | null {
	const key = refKey(entry.ref);
	return items.find((item) => item.action === "delete" && revisionKey(item) === key)?.id ?? null;
}

/** 两层条目、改动记录（分页）、名册（bot 作者的名字与形象）。 */
function useMemoryData(cwd: string | null) {
	const t = useT();
	const [entries, setEntries] = useState<MemoryEntries | null>(null);
	const [revisions, setRevisions] = useState<MemoryRevisionPage>({ items: [], total: 0 });
	const [bots, setBots] = useState<BotSummary[]>([]);
	const [loadError, setLoadError] = useState<string | null>(null);

	const reload = useCallback(async (): Promise<MemoryRevisionPage | null> => {
		const pi = getPi();
		setLoadError(null);
		try {
			const [next, page] = await Promise.all([
				pi.memoryEntries(cwd),
				pi.memoryRevisions(cwd, { offset: 0, limit: REVISION_PAGE }),
			]);
			setEntries(next);
			setRevisions(page);
			return page;
		} catch (error) {
			setLoadError(memoryErrorText(t, error));
			return null;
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

	const loadMore = async () => {
		const page = await getPi().memoryRevisions(cwd, { offset: revisions.items.length, limit: REVISION_PAGE });
		setRevisions((previous) => ({ items: [...previous.items, ...page.items], total: page.total }));
	};

	return { entries, revisions, bots, loadError, reload, loadMore };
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
	const changed = (text: string, revisionId: number | null | undefined): MemoryNotice => ({
		text,
		revisionId: revisionId ?? null,
		noRecord: revisionId == null,
	});

	return {
		...data,
		actionError,
		notice,
		busy,
		dismiss: () => setNotice(null),
		loadMore: () => data.loadMore().catch((error) => setActionError(memoryErrorText(t, error))),
		create: (input: MemoryCreateInput) =>
			run(async () => {
				const { revisionId } = await getPi().memoryCreate(cwd, input);
				await reload();
				return changed(t("memoryPage.toast.created", { title: cleanBotText(input.title, true) }), revisionId);
			}),
		edit: (entry: MemoryEntryView, patch: MemoryEditPatch) =>
			run(async () => {
				const { revisionId } = await getPi().memoryEdit(cwd, entry.ref, patch);
				await reload();
				return changed(
					t("memoryPage.toast.edited", { title: cleanBotText(patch.title ?? entry.title, true) }),
					revisionId,
				);
			}),
		remove: (entry: MemoryEntryView) =>
			run(async () => {
				await getPi().memoryDelete(cwd, entry.ref);
				const page = await reload();
				return changed(
					t("memoryPage.toast.deleted", { title: cleanBotText(entry.title, true) }),
					page && findDeleteRevision(page.items, entry),
				);
			}),
		undo: (revisionId: number) =>
			run(async () => {
				await getPi().memoryUndo(cwd, revisionId);
				await reload();
				return { text: t("memoryPage.toast.undone"), revisionId: null, noRecord: false };
			}),
		clear: (projectDir: string) =>
			run(async () => {
				const { cleared } = await getPi().memoryClearProject(projectDir, { confirm: true });
				await reload();
				return { text: t("memoryPage.clear.done", { count: cleared }), revisionId: null, noRecord: false };
			}),
	};
}
