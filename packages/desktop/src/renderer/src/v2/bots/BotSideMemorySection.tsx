import type { MemoryEntries } from "@drone/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { sortByRecent } from "../knowledge/memory-sort";
import { openKnowledgeFor } from "../knowledge/memory-target";
import { serializeUnifiedMemoryDoc, syncUnifiedMemoryDoc, unifiedMemorySummary } from "./unified-memory-doc";

/** 文档正文的行数与字数统计（空文档为 0 行 · 0 字）。 */
export function docCounts(text: string | undefined): { lines: number; chars: number } {
	const safe = text ?? "";
	return { lines: safe.length === 0 ? 0 : safe.split("\n").length, chars: safe.length };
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

/** Bot 页的统一记忆文档状态与无损双向保存（合成为一整篇 MEMORY.md，底层存储格式不变）。 */
export function useBotMemory(cwd: string | null) {
	const t = useT();
	const { entries, reload } = useMemoryList(cwd);
	const [busy, setBusy] = useState(false);
	const pi = getPi();
	const global = useMemo(() => sortByRecent(entries?.global ?? []), [entries]);
	const project = useMemo(
		() => sortByRecent((entries?.projectAvailable ? entries.project : null) ?? []),
		[entries],
	);
	const projectAvailable = Boolean(entries?.projectAvailable);
	const unifiedDoc = useMemo(
		() => serializeUnifiedMemoryDoc({ global, project, projectAvailable }),
		[global, project, projectAvailable],
	);

	const canWrite =
		typeof pi.memoryEdit === "function" ||
		typeof pi.memoryCreate === "function" ||
		typeof pi.memoryDelete === "function";

	const saveUnifiedDoc = async (editedMarkdown: string): Promise<boolean> => {
		setBusy(true);
		try {
			const original = [...global, ...project];
			const result = await syncUnifiedMemoryDoc(
				editedMarkdown,
				original,
				{
					edit: async (entry, patch) => {
						await pi.memoryEdit(cwd, entry.ref, patch);
					},
					create: async (input) => {
						await pi.memoryCreate(cwd, input);
					},
					remove: async (entry) => {
						await pi.memoryDelete(cwd, entry.ref);
					},
				},
				{
					projectAvailable,
					confirmDelete: (removed) =>
						askConfirm({
							title: t("bots.v2.memoryDocDeleteTitle"),
							body: t("bots.v2.memoryDocDeleteBody", { count: removed.length }),
							confirmLabel: t("bots.v2.side.memoryDelete"),
							danger: true,
						}),
				},
			);
			if (result.cancelled) return false;
			reload();
			pushToast("info", "bots.v2.memoryDocSaved");
			return true;
		} catch (error) {
			const msg = stripIpcErrorPrefix(error instanceof Error ? error.message : String(error));
			pushToast("error", "bots.v2.side.memoryFailed", msg);
			return false;
		} finally {
			setBusy(false);
		}
	};

	return {
		global,
		project,
		projectAvailable,
		unifiedDoc,
		busy,
		canWrite,
		saveUnifiedDoc,
	};
}

export type BotMemory = ReturnType<typeof useBotMemory>;

/** 中栏 MEMORY.md 总文档卡片：与 soul.md 上下呼应，点击右侧直接整篇编辑。 */
export function BotMemoryDocCard(props: { cwd: string | null; memory: BotMemory; onOpen: () => void }) {
	const t = useT();
	const counts = docCounts(props.memory.unifiedDoc);
	const all = [...props.memory.project, ...props.memory.global];
	const summary = unifiedMemorySummary(all);
	return (
		<div className="v2-bot-soul v2-bot-mem-card" data-testid="v2-bot-memory-card">
			<div className="v2-bot-soul-main">
				<button
					type="button"
					className="v2-bot-link v2-bot-soul-link"
					title={t("bots.v2.memoryDocLinkTitle")}
					onClick={props.onOpen}
				>
					MEMORY.md
				</button>
				<span className="v2-bot-soul-path tabular-nums">
					{t("bots.v2.memoryDocMeta", {
						global: props.memory.global.length,
						project: props.memory.project.length,
						lines: counts.lines,
						chars: counts.chars,
					})}
				</span>
				<p className="v2-bot-soul-summary">{summary || t("bots.v2.memoryDocEmpty")}</p>
			</div>
			<span className="v2-bot-soul-actions">
				<button type="button" onClick={props.onOpen}>
					{t("bots.v2.soulViewSide")}
				</button>
				<button type="button" onClick={() => openKnowledgeFor(props.cwd ?? "", "memory")}>
					{t("bots.v2.memoryManageLink")}
				</button>
			</span>
		</div>
	);
}

/** 右栏默认摘要态：与 soul.md 并列的单条 MEMORY.md 总文档入口。 */
export function BotSideMemorySection({
	cwd,
	memory,
	focusSignal,
	onOpen,
}: {
	cwd: string | null;
	memory: BotMemory;
	focusSignal: number;
	onOpen: () => void;
}) {
	const t = useT();
	const ref = useRef<HTMLElement>(null);
	useEffect(() => {
		if (focusSignal > 0) ref.current?.scrollIntoView?.({ block: "start", behavior: "smooth" });
	}, [focusSignal]);
	const counts = docCounts(memory.unifiedDoc);
	return (
		<section ref={ref} className="v2-side-section" data-testid="v2-bot-side-memory">
			<div className="v2-side-head">
				<span>{t("bots.v2.side.memoryDocOpen")}</span>
				<button
					type="button"
					className="v2-side-action"
					onClick={() => openKnowledgeFor(cwd ?? "", "memory")}
				>
					{t("bots.v2.side.memoryManageAll")}
				</button>
			</div>
			<div className="v2-side-row-top">
				<button
					type="button"
					className="v2-side-link v2-bot-soul-link"
					title={t("bots.v2.memoryDocLinkTitle")}
					onClick={onOpen}
				>
					MEMORY.md
				</button>
				<span className="v2-side-time tabular-nums">{t("bots.v2.soulCount", counts)}</span>
			</div>
			<p className="v2-side-meta">
				{t("bots.v2.side.memoryCounts", {
					global: memory.global.length,
					project: memory.project.length,
				})}
			</p>
		</section>
	);
}
