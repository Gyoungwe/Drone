import type { MemoryEntries } from "@drone/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { useI18nStore, useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { pushToast } from "../../stores/toasts";
import { askConfirm } from "../confirm-store";
import { sortByRecent } from "../knowledge/memory-sort";
import { openKnowledgeFor } from "../knowledge/memory-target";
import {
	type MemoryLayer,
	serializeScopedMemoryDoc,
	serializeUnifiedMemoryDoc,
	syncUnifiedMemoryDoc,
	unifiedMemorySummary,
} from "./unified-memory-doc";

/** 文档正文的行数与字数统计（空文档为 0 行 · 0 字）。 */
export function docCounts(text: string | undefined): { lines: number; chars: number } {
	const safe = text ?? "";
	return { lines: safe.length === 0 ? 0 : safe.split("\n").length, chars: safe.length };
}

function useMemoryList(cwd: string | null) {
	const [state, setState] = useState<{ entries: MemoryEntries | null; loadedCwd: string | null }>({
		entries: null,
		loadedCwd: null,
	});
	const [rev, setRev] = useState(0);
	const reload = useCallback(() => setRev((n) => n + 1), []);
	useEffect(() => {
		let live = true;
		const pi = getPi();
		setState((prev) => (prev.loadedCwd === cwd ? prev : { entries: null, loadedCwd: null }));
		if (typeof pi.memoryEntries !== "function") {
			setState({ entries: null, loadedCwd: cwd });
			return;
		}
		void rev;
		pi.memoryEntries(cwd ?? "")
			.then((data) => {
				if (live) setState({ entries: data, loadedCwd: cwd });
			})
			.catch(() => {
				if (live) setState({ entries: null, loadedCwd: cwd });
			});
		return () => {
			live = false;
		};
	}, [cwd, rev]);
	return { entries: state.loadedCwd === cwd ? state.entries : null, loadedCwd: state.loadedCwd, reload };
}

async function executeMemoryDocSync(args: {
	cwd: string | null;
	editedMarkdown: string;
	scope?: MemoryLayer;
	global: MemoryEntries["global"];
	project: MemoryEntries["global"];
	projectAvailable: boolean;
	t: ReturnType<typeof useT>;
	reload: () => void;
}): Promise<boolean> {
	const pi = getPi();
	const original =
		args.scope === "global"
			? args.global
			: args.scope === "project"
				? args.project
				: [...args.global, ...args.project];
	const result = await syncUnifiedMemoryDoc(
		args.editedMarkdown,
		original,
		{
			edit: async (entry, patch) => {
				await pi.memoryEdit(args.cwd, entry.ref, patch);
			},
			create: async (input) => {
				await pi.memoryCreate(args.cwd, input);
			},
			remove: async (entry) => {
				await pi.memoryDelete(args.cwd, entry.ref);
			},
		},
		{
			projectAvailable:
				args.scope === "project"
					? args.projectAvailable
					: args.scope === "global"
						? false
						: args.projectAvailable,
			scope: args.scope,
			confirmDelete: (removed) =>
				askConfirm({
					title: args.t("bots.v2.memoryDocDeleteTitle"),
					body: args.t("bots.v2.memoryDocDeleteBody", { count: removed.length }),
					confirmLabel: args.t("bots.v2.side.memoryDelete"),
					danger: true,
				}),
		},
	);
	if (result.cancelled) return false;
	args.reload();
	pushToast("info", "bots.v2.memoryDocSaved");
	return true;
}

/** Bot 页的统一记忆文档状态与无损双向保存（合成为一整篇 MEMORY.md，底层存储格式不变）。 */
export function useBotMemory(cwd: string | null) {
	const t = useT();
	const { entries, loadedCwd, reload } = useMemoryList(cwd);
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
	const globalDoc = useMemo(() => serializeScopedMemoryDoc(global, "global"), [global]);
	const projectDoc = useMemo(() => serializeScopedMemoryDoc(project, "project"), [project]);
	const canWrite =
		loadedCwd === cwd &&
		typeof pi.memoryEdit === "function" &&
		typeof pi.memoryCreate === "function" &&
		typeof pi.memoryDelete === "function";

	const runSync = async (editedMarkdown: string, scope?: MemoryLayer): Promise<boolean> => {
		if (loadedCwd !== cwd) return false;
		setBusy(true);
		try {
			return await executeMemoryDocSync({
				cwd,
				editedMarkdown,
				scope,
				global,
				project,
				projectAvailable,
				t,
				reload,
			});
		} catch (error) {
			const msg = stripIpcErrorPrefix(error instanceof Error ? error.message : String(error));
			pushToast("error", "bots.v2.side.memoryFailed", msg);
			return false;
		} finally {
			setBusy(false);
		}
	};

	const saveUnifiedDoc = (editedMarkdown: string) => runSync(editedMarkdown);
	const saveScopedDoc = (scope: MemoryLayer, editedMarkdown: string) => runSync(editedMarkdown, scope);

	return {
		global,
		project,
		projectAvailable,
		unifiedDoc,
		globalDoc,
		projectDoc,
		busy,
		canWrite,
		saveUnifiedDoc,
		saveScopedDoc,
	};
}

export type BotMemory = ReturnType<typeof useBotMemory>;

function projectFolderName(cwd: string | null): string | null {
	if (!cwd) return null;
	const segs = cwd.replaceAll("\\", "/").split("/").filter(Boolean);
	return segs.at(-1) ?? null;
}

/** 中栏 MEMORY.md 总文档卡片：提供全局与项目记忆独立入口，点击右侧直接分域编辑。 */
export function BotMemoryDocCard(props: {
	cwd: string | null;
	memory: BotMemory;
	onOpen: (scope: MemoryLayer) => void;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const counts = docCounts(props.memory.unifiedDoc);
	const all = [...props.memory.project, ...props.memory.global];
	const summary = unifiedMemorySummary(all);
	const globalLabel = language === "zh" ? "MEMORY.md（全局）" : "MEMORY.md (Global)";
	const projectLabel = language === "zh" ? "MEMORY.md（项目）" : "MEMORY.md (Project)";
	return (
		<div className="v2-bot-soul v2-bot-mem-card" data-testid="v2-bot-memory-card">
			<div className="v2-bot-soul-main">
				<span className="v2-bot-mem-links">
					<button
						type="button"
						className="v2-bot-link v2-bot-soul-link"
						title={t("bots.v2.memoryDocLinkTitle")}
						onClick={() => props.onOpen("global")}
					>
						{globalLabel}
					</button>
					<span className="v2-bot-mem-sep" aria-hidden="true">
						·
					</span>
					<button
						type="button"
						className="v2-bot-link v2-bot-soul-link"
						title={t("bots.v2.memoryDocLinkTitle")}
						onClick={() => props.onOpen("project")}
					>
						{projectLabel}
					</button>
				</span>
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
				<button type="button" onClick={() => props.onOpen("global")}>
					{t("bots.v2.soulViewSide")}
				</button>
				<button type="button" onClick={() => openKnowledgeFor(props.cwd ?? "", "memory")}>
					{t("bots.v2.memoryManageLink")}
				</button>
			</span>
		</div>
	);
}

/** 右栏默认摘要态：明确拆分为「全局记忆」与「项目记忆」两个独立小块，各自在 DocShell 中分域读写。 */
export function BotSideMemorySection({
	cwd,
	memory,
	focusSignal,
	onOpen,
}: {
	cwd: string | null;
	memory: BotMemory;
	focusSignal: number;
	onOpen: (scope: MemoryLayer) => void;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const ref = useRef<HTMLElement>(null);
	useEffect(() => {
		if (focusSignal > 0) ref.current?.scrollIntoView?.({ block: "start", behavior: "smooth" });
	}, [focusSignal]);
	const globalCounts = docCounts(memory.globalDoc);
	const projectCounts = docCounts(memory.projectDoc);
	const globalSummary = unifiedMemorySummary(memory.global);
	const projectSummary = unifiedMemorySummary(memory.project);
	const folder = projectFolderName(cwd);
	const isZh = language === "zh";
	const globalCountText = isZh ? `${memory.global.length} 条` : `${memory.global.length}`;
	const projectCountText = isZh ? `${memory.project.length} 条` : `${memory.project.length}`;
	const projectScopeText = memory.projectAvailable
		? folder
			? `${folder} · ${projectCountText}`
			: projectCountText
		: isZh
			? "日常空间（未选项目）"
			: "Casual space (no project)";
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

			<div className="v2-side-mem-block" data-testid="v2-bot-side-memory-global">
				<div className="v2-side-mem-subhead">
					<span>{isZh ? "全局记忆" : "Global memory"}</span>
					<span className="v2-side-time tabular-nums">{globalCountText}</span>
				</div>
				<div className="v2-side-row-top">
					<button
						type="button"
						className="v2-side-link v2-bot-soul-link"
						title={isZh ? "查看或编辑全局长期记忆" : "View or edit global long-term memory"}
						onClick={() => onOpen("global")}
					>
						{isZh ? "MEMORY.md（全局）" : "MEMORY.md (Global)"}
					</button>
					<span className="v2-side-time tabular-nums">{t("bots.v2.soulCount", globalCounts)}</span>
				</div>
				<p className="v2-side-meta">
					{globalSummary || (isZh ? "暂无全局记忆条目" : "No global memory entries yet")}
				</p>
			</div>

			<div className="v2-side-mem-block" data-testid="v2-bot-side-memory-project">
				<div className="v2-side-mem-subhead">
					<span>{isZh ? "项目记忆" : "Project memory"}</span>
					<span className="v2-side-time tabular-nums" title={cwd ?? undefined}>
						{projectScopeText}
					</span>
				</div>
				<div className="v2-side-row-top">
					<button
						type="button"
						className="v2-side-link v2-bot-soul-link"
						title={isZh ? "查看或编辑当前项目记忆" : "View or edit current project memory"}
						onClick={() => onOpen("project")}
					>
						{isZh ? "MEMORY.md（项目）" : "MEMORY.md (Project)"}
					</button>
					<span className="v2-side-time tabular-nums">{t("bots.v2.soulCount", projectCounts)}</span>
				</div>
				<p className="v2-side-meta">
					{memory.projectAvailable
						? projectSummary || (isZh ? "当前项目暂无记忆条目" : "No project memory entries yet")
						: isZh
							? "切换到课题工作区后即可读写本项目记忆"
							: "Switch to a project workspace to read/write project memory"}
				</p>
			</div>
		</section>
	);
}
