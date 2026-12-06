import { FILE_MENU, type FileMenuAction, relativeToCwd } from "@drone/shared";
import { getPi } from "../../api";
import type { useT } from "../../i18n";
import { COMPOSER_FOCUS_EVENT, NEW_SESSION_DRAFT_KEY, useDraftStore } from "../../stores/drafts";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { type ContextMenuGroups, useContextMenuStore } from "./ContextMenu";

type T = ReturnType<typeof useT>;
export interface FileMenuTarget {
	/** 绝对路径或相对 cwd 的路径 */
	path: string;
	cwd?: string;
}

const report = () => (error: unknown) =>
	pushToast("error", "contextMenu.failed", error instanceof Error ? error.message : String(error));

/** 删除（移到回收站）前的确认；缺省系统框（旧界面），V2 传 askTrashConfirm。 */
export type ConfirmTrash = (name: string) => boolean | Promise<boolean>;

/** 文件右键菜单 12 项（P7），顺序见 shared FILE_MENU。 */
export function buildFileMenu(
	target: FileMenuTarget,
	t: T,
	confirmTrash: ConfirmTrash = (name) => window.confirm(t("contextMenu.file.confirmDelete", { name })),
): ContextMenuGroups {
	const pi = getPi();
	const cwd = target.cwd ?? null;
	const name = target.path.split(/[\\/]/).pop() || target.path;
	const fail = report();
	const run: Record<FileMenuAction, () => void> = {
		view: () =>
			useUiStore.getState().openResourcePreview({ href: target.path, cwd: target.cwd, label: name }),
		download: () => void pi.fileAction("download", target.path, cwd, null).catch(fail),
		addToChat: () => {
			const key = useSessionsStore.getState().activeSessionId ?? NEW_SESSION_DRAFT_KEY;
			const rel = relativeToCwd(target.path, target.cwd);
			useDraftStore
				.getState()
				.updateDraft(key, (entry) =>
					entry.attachments.includes(rel) ? entry : { ...entry, attachments: [...entry.attachments, rel] },
				);
			window.dispatchEvent(new Event(COMPOSER_FOCUS_EVENT));
		},
		openDefault: () => void pi.fileAction("openDefault", target.path, cwd, null).catch(fail),
		reveal: () => void pi.fileAction("reveal", target.path, cwd, null).catch(fail),
		openInEditor: () => void pi.fileAction("openInEditor", target.path, cwd, null).catch(fail),
		copyPath: () => void navigator.clipboard.writeText(target.path).catch(fail),
		copyRelativePath: () =>
			void navigator.clipboard.writeText(relativeToCwd(target.path, target.cwd)).catch(fail),
		cut: () => void pi.fileAction("cut", target.path, cwd, null).catch(fail),
		copy: () => void pi.fileAction("copy", target.path, cwd, null).catch(fail),
		rename: () =>
			useContextMenuStore.getState().askText({
				title: t("contextMenu.file.renameTitle"),
				initial: name,
				confirmLabel: t("contextMenu.file.rename"),
				onSubmit: (value) =>
					void pi
						.fileAction("rename", target.path, cwd, value)
						.then((next) => next && pushToast("info", "contextMenu.renamed", next))
						.catch(fail),
			}),
		delete: () =>
			void Promise.resolve(confirmTrash(name))
				.then((ok) => (ok ? pi.fileAction("trash", target.path, cwd, null) : undefined))
				.catch(fail),
	};
	return FILE_MENU.map((group) =>
		group.map((id) => ({
			id,
			label: t(`contextMenu.file.${id}`),
			danger: id === "delete",
			onSelect: run[id],
		})),
	);
}
