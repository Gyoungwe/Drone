import type {
	MemoryCreateInput,
	MemoryEditPatch,
	MemoryEntries,
	MemoryEntryRef,
	MemoryEntryView,
} from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { formatRunTime } from "../../components/bots/bot-format";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { sortByRecent } from "../knowledge/memory-sort";
import { openKnowledgeFor } from "../knowledge/memory-target";

export function memoryEntryKey(entry: MemoryEntryView): string {
	return `${entry.layer}:${entry.ref.kind === "file" ? entry.ref.file : entry.ref.id}`;
}

/** 右栏记忆编辑草稿。 */
export interface MemoryDraft {
	layer: MemoryCreateInput["layer"];
	claim: MemoryCreateInput["claim"];
	title: string;
	body: string;
}

/** 新建成功后用草稿拼一条预览条目，让右栏直接切回渲染视图（列表随后重读）。 */
export function draftPreviewEntry(ref: MemoryEntryRef, draft: MemoryDraft): MemoryEntryView {
	const now = Date.now();
	return {
		ref,
		layer: draft.layer,
		kind: "file",
		title: draft.title.trim(),
		description: "",
		body: draft.body,
		type: "project",
		author: null,
		authorKind: "user",
		claim: draft.claim,
		legacy: false,
		reviewAs: draft.claim,
		externallyModified: false,
		userEdited: false,
		createdAt: now,
		updatedAt: now,
	};
}

function reportMemoryFail(error: unknown): void {
	const msg = stripIpcErrorPrefix(error instanceof Error ? error.message : String(error));
	pushToast("error", "bots.v2.side.memoryFailed", msg);
}

function useMemoryList(cwd: string | null) {
	const [entries, setEntries] = useState<MemoryEntries | null>(null);
	const [rev, setRev] = useState(0);
	const reload = useCallback(() => setRev((n) => n + 1), []);
	useEffect(() => {
		let live = true;
		const pi = getPi();
		if (typeof pi.memoryEntries !== "function") {
			setEntries(null);
			return;
		}
		void rev;
		pi.memoryEntries(cwd ?? "")
			.then((data) => {
				if (live) setEntries(data);
			})
			.catch(() => {
				if (live) setEntries(null);
			});
		return () => {
			live = false;
		};
	}, [cwd, rev]);
	return { entries, reload };
}

/** Bot 右栏的记忆数据与增删改：列表按时间最新排序，操作返回是否成功，供右栏文档检视器切回预览。 */
export function useBotMemory(cwd: string | null) {
	const t = useT();
	const { entries, reload } = useMemoryList(cwd);
	const [busy, setBusy] = useState(false);
	const pi = getPi();
	const run = async <R,>(
		work: () => Promise<R>,
		toastKey: "memoryCreated" | "memorySaved" | "memoryDeleted",
	): Promise<R | null> => {
		setBusy(true);
		try {
			const result = await work();
			reload();
			pushToast("info", `bots.v2.side.${toastKey}`);
			return result;
		} catch (error) {
			reportMemoryFail(error);
			return null;
		} finally {
			setBusy(false);
		}
	};
	const create = (input: MemoryCreateInput): Promise<MemoryEntryRef | null> =>
		run(() => pi.memoryCreate(cwd, input).then((r) => r.ref), "memoryCreated");
	const edit = async (entry: MemoryEntryView, patch: MemoryEditPatch): Promise<boolean> =>
		(await run(() => pi.memoryEdit(cwd, entry.ref, patch).then(() => true), "memorySaved")) === true;
	const remove = async (entry: MemoryEntryView): Promise<boolean> => {
		const ok = await askConfirm({
			title: t("bots.v2.side.memoryDeleteTitle"),
			body: t("bots.v2.side.memoryDeleteBody", { title: entry.title }),
			confirmLabel: t("bots.v2.side.memoryDelete"),
			danger: true,
		});
		if (!ok) return false;
		return (await run(() => pi.memoryDelete(cwd, entry.ref).then(() => true), "memoryDeleted")) === true;
	};
	return {
		global: sortByRecent(entries?.global ?? []),
		project: sortByRecent((entries?.projectAvailable ? entries.project : null) ?? []),
		projectAvailable: Boolean(entries?.projectAvailable),
		busy,
		canCreate: typeof pi.memoryCreate === "function",
		canEdit: typeof pi.memoryEdit === "function",
		canDelete: typeof pi.memoryDelete === "function",
		create,
		edit,
		remove,
	};
}

export type BotMemory = ReturnType<typeof useBotMemory>;

function MemoryLinkList({
	label,
	items,
	onOpen,
}: {
	label: string;
	items: readonly MemoryEntryView[];
	onOpen: (entry: MemoryEntryView) => void;
}) {
	const t = useT();
	if (items.length === 0) return <p className="v2-side-meta">{label}</p>;
	return (
		<>
			<p className="v2-side-meta">{label}</p>
			<ul className="v2-side-list">
				{items.map((entry) => {
					const at = entry.updatedAt ?? entry.createdAt;
					return (
						<li key={memoryEntryKey(entry)} className="v2-side-row" data-testid="v2-bot-side-memory-item">
							<div className="v2-side-row-top">
								<button
									type="button"
									className="v2-side-link v2-side-row-title"
									title={entry.title}
									onClick={() => onOpen(entry)}
								>
									{entry.title}
								</button>
								<span className="v2-side-time">{at ? formatRunTime(at) : t("bots.v2.doc.noTime")}</span>
							</div>
						</li>
					);
				})}
			</ul>
		</>
	);
}

/** Bot 右栏「记忆条目」区块：标题即超链接，点开在右栏文档检视器里渲染 / 编辑；分节标出全局与项目条数。 */
export function BotSideMemorySection({
	cwd,
	memory,
	focusSignal,
	onOpen,
	onCreate,
}: {
	cwd: string | null;
	memory: BotMemory;
	focusSignal: number;
	onOpen: (entry: MemoryEntryView) => void;
	onCreate: () => void;
}) {
	const t = useT();
	const ref = useRef<HTMLElement>(null);
	useEffect(() => {
		if (focusSignal > 0) ref.current?.scrollIntoView?.({ block: "start", behavior: "smooth" });
	}, [focusSignal]);
	const total = memory.global.length + memory.project.length;
	return (
		<section ref={ref} className="v2-side-section" data-testid="v2-bot-side-memory">
			<div className="v2-side-head">
				<span>
					{t("bots.v2.side.memoryTitle")} <span className="v2-side-count">{total}</span>
				</span>
				<span className="v2-side-head-actions">
					{memory.canCreate && (
						<button type="button" className="v2-side-action" onClick={onCreate}>
							{t("bots.v2.side.memoryAdd")}
						</button>
					)}
					<button
						type="button"
						className="v2-side-action"
						onClick={() => openKnowledgeFor(cwd ?? "", "memory")}
					>
						{t("bots.v2.side.memoryManageAll")}
					</button>
				</span>
			</div>
			{total === 0 && <p className="v2-side-empty">{t("bots.v2.side.memoryEmpty")}</p>}
			<MemoryLinkList
				label={t("bots.v2.side.memoryProjectCount", { count: memory.project.length })}
				items={memory.project}
				onOpen={onOpen}
			/>
			<MemoryLinkList
				label={t("bots.v2.side.memoryGlobalCount", { count: memory.global.length })}
				items={memory.global}
				onOpen={onOpen}
			/>
		</section>
	);
}
