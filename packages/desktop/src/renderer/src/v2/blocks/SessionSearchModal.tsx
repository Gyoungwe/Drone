import type { SessionMeta } from "@drone/shared";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useProjectsStore } from "../../stores/projects";
import { pushToast } from "../../stores/toasts";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { EditorialModal, MetaTag, Segmented, V2Button } from "../primitives";
import { unarchiveSidebarSession } from "../session-menu";
import "./session-search-modal.css";

type SearchScope = "all" | "active" | "archived";

export interface SessionSearchModalProps {
	open: boolean;
	onClose: () => void;
}

interface SearchRowItem {
	session: SessionMeta;
	title: string;
	projectName: string;
	preview: string;
	searchHaystack: string;
}

function projectNameFromCwd(cwd: string): string {
	const trimmed = cwd.replace(/[\\/]+$/u, "");
	return trimmed.split(/[\\/]/u).pop() || cwd || "/";
}

function sessionPreviewText(session: SessionMeta, messages: readonly object[] | undefined): string {
	if (messages && messages.length > 0) {
		for (let i = messages.length - 1; i >= 0; i -= 1) {
			const msg = messages[i];
			if (msg && "text" in msg && typeof msg.text === "string") {
				const text = msg.text.trim();
				if (text) return text.slice(0, 120);
			}
		}
	}
	return session.modelLabel ?? "";
}

function SearchResultRow({
	item,
	selected,
	restoring,
	onHover,
	onOpen,
	onRestore,
}: {
	item: SearchRowItem;
	selected: boolean;
	restoring: boolean;
	onHover: () => void;
	onOpen: () => void;
	onRestore: () => void;
}) {
	const t = useT();
	const { session } = item;
	return (
		<li
			className={`v2-session-search-row${selected ? " is-selected" : ""}`}
			onMouseEnter={onHover}
			data-testid={`v2-session-search-item-${session.sessionId}`}
		>
			<button type="button" className="v2-session-search-hit" onClick={onOpen}>
				<span className="v2-session-search-head">
					<span className="v2-session-search-title">{item.title}</span>
					{session.archived && (
						<MetaTag testId={`v2-session-archived-tag-${session.sessionId}`}>
							{t("contextMenu.sessionSearch.archivedTag")}
						</MetaTag>
					)}
				</span>
				<span className="v2-session-search-meta">
					{item.projectName} · {session.cwd} ·{" "}
					{t("contextMenu.sessionSearch.messagesCount", { count: session.messageCount })}
				</span>
				{item.preview && <span className="v2-session-search-preview">{item.preview}</span>}
			</button>
			{session.archived && (
				<V2Button
					size="sm"
					disabled={restoring}
					onClick={onRestore}
					data-testid={`v2-session-restore-${session.sessionId}`}
				>
					{t("contextMenu.sessionSearch.restore")}
				</V2Button>
			)}
		</li>
	);
}

function filterSearchSessions(
	allSessions: readonly SessionMeta[],
	bySession: Record<string, { messages: readonly object[] } | undefined>,
	query: string,
	scope: SearchScope,
	untitled: string,
): SearchRowItem[] {
	const sorted = [...allSessions]
		.filter((s) => Boolean(s.sessionFile) && s.sessionKind !== "subagent")
		.sort((a, b) => (b.modifiedAt ?? b.createdAt) - (a.modifiedAt ?? a.createdAt));
	const scoped = sorted.filter((s) => {
		if (scope === "active") return !s.archived;
		if (scope === "archived") return Boolean(s.archived);
		return true;
	});
	const needle = query.trim().toLowerCase();
	return scoped
		.map((session) => {
			const title = session.name?.trim() || untitled;
			const projectName = projectNameFromCwd(session.cwd);
			const preview = sessionPreviewText(session, bySession[session.sessionId]?.messages);
			const searchHaystack = `${title} ${projectName} ${session.cwd} ${preview}`.toLowerCase();
			return { session, title, projectName, preview, searchHaystack };
		})
		.filter((item) => !needle || item.searchHaystack.includes(needle));
}

function openSelectedSession(session: SessionMeta, onClose: () => void): void {
	if (!session.sessionFile) return;
	useKnowledgeStore.getState().close();
	onClose();
	void useProjectsStore
		.getState()
		.openSession(session)
		.then(() => useUiStore.getState().setView("chat"))
		.catch((error: unknown) =>
			pushToast("error", "contextMenu.failed", String((error as Error)?.message ?? error)),
		);
}

function SearchResultsBody({
	items,
	scope,
	clampedIndex,
	restoringId,
	onHover,
	onOpen,
	onRestore,
}: {
	items: readonly SearchRowItem[];
	scope: SearchScope;
	clampedIndex: number;
	restoringId: string | null;
	onHover: (idx: number) => void;
	onOpen: (session: SessionMeta) => void;
	onRestore: (session: SessionMeta) => void;
}) {
	const t = useT();
	if (items.length === 0) {
		return (
			<p className="v2-session-search-empty" data-testid="v2-session-search-empty">
				{scope === "archived"
					? t("contextMenu.sessionSearch.emptyArchived")
					: t("contextMenu.sessionSearch.empty")}
			</p>
		);
	}
	return (
		<ul className="v2-session-search-list" data-testid="v2-session-search-list">
			{items.map((item, idx) => (
				<SearchResultRow
					key={item.session.sessionId}
					item={item}
					selected={idx === clampedIndex}
					restoring={restoringId === item.session.sessionId}
					onHover={() => onHover(idx)}
					onOpen={() => onOpen(item.session)}
					onRestore={() => onRestore(item.session)}
				/>
			))}
		</ul>
	);
}

function SearchToolbar({
	inputRef,
	query,
	scope,
	onQuery,
	onScope,
}: {
	inputRef: React.RefObject<HTMLInputElement | null>;
	query: string;
	scope: SearchScope;
	onQuery: (next: string) => void;
	onScope: (next: SearchScope) => void;
}) {
	const t = useT();
	return (
		<div className="v2-session-search-bar">
			<input
				ref={inputRef}
				type="search"
				className="v2-session-search-input"
				value={query}
				onChange={(e) => onQuery(e.target.value)}
				placeholder={t("contextMenu.sessionSearch.placeholder")}
				aria-label={t("contextMenu.sessionSearch.placeholder")}
				data-testid="v2-session-search-input"
			/>
			<Segmented
				value={scope}
				onChange={onScope}
				options={[
					{ value: "all" as const, label: t("contextMenu.sessionSearch.scopeAll") },
					{ value: "active" as const, label: t("contextMenu.sessionSearch.scopeActive") },
					{ value: "archived" as const, label: t("contextMenu.sessionSearch.scopeArchived") },
				]}
				label={t("contextMenu.sessionSearch.title")}
			/>
		</div>
	);
}

function handleSearchModalKeyDown(
	event: KeyboardEvent<HTMLDivElement>,
	items: readonly SearchRowItem[],
	clampedIndex: number,
	setSelectedIndex: (updater: (prev: number) => number) => void,
	onClose: () => void,
): void {
	if (event.nativeEvent.isComposing) return;
	if (event.key === "ArrowDown" && items.length > 0) {
		event.preventDefault();
		setSelectedIndex((prev) => (prev + 1) % items.length);
	} else if (event.key === "ArrowUp" && items.length > 0) {
		event.preventDefault();
		setSelectedIndex((prev) => (prev - 1 + items.length) % items.length);
	} else if (event.key === "Enter" && items[clampedIndex]) {
		if (event.target instanceof HTMLElement && event.target.closest("button")) return;
		event.preventDefault();
		openSelectedSession(items[clampedIndex].session, onClose);
	}
}

/** 全局 Cmd+K / Ctrl+K 会话搜索与归档管理弹窗（基于 EditorialModal 原生 Top Layer）。 */
export function SessionSearchModal({ open, onClose }: SessionSearchModalProps) {
	const t = useT();
	const allSessions = useProjectsStore((s) => s.allSessions);
	const bySession = useTranscriptStore((s) => s.bySession);
	const [query, setQuery] = useState("");
	const [scope, setScope] = useState<SearchScope>("all");
	const [selectedIndex, setSelectedIndex] = useState(0);
	const [restoringId, setRestoringId] = useState<string | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!open) return;
		setQuery("");
		setSelectedIndex(0);
		queueMicrotask(() => inputRef.current?.focus());
	}, [open]);

	const items = useMemo(
		() => filterSearchSessions(allSessions, bySession, query, scope, t("projects.untitled")),
		[allSessions, bySession, query, scope, t],
	);
	const clampedIndex = items.length === 0 ? 0 : Math.min(selectedIndex, items.length - 1);

	const handleRestore = (session: SessionMeta) => {
		setRestoringId(session.sessionId);
		void unarchiveSidebarSession(session)
			.catch((error: unknown) =>
				pushToast("error", "contextMenu.failed", String((error as Error)?.message ?? error)),
			)
			.finally(() => setRestoringId(null));
	};

	return (
		<EditorialModal
			open={open}
			onClose={onClose}
			title={t("contextMenu.sessionSearch.title")}
			subtitle={t("contextMenu.sessionSearch.subtitle")}
			size="md"
			footerHint={t("contextMenu.sessionSearch.footerHint")}
			testId="v2-session-search-modal"
		>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: keyboard list navigation bound to modal search container */}
			<div
				className="v2-session-search"
				onKeyDown={(e) => handleSearchModalKeyDown(e, items, clampedIndex, setSelectedIndex, onClose)}
			>
				<SearchToolbar
					inputRef={inputRef}
					query={query}
					scope={scope}
					onQuery={(next) => {
						setQuery(next);
						setSelectedIndex(0);
					}}
					onScope={(next) => {
						setScope(next);
						setSelectedIndex(0);
					}}
				/>
				<SearchResultsBody
					items={items}
					scope={scope}
					clampedIndex={clampedIndex}
					restoringId={restoringId}
					onHover={setSelectedIndex}
					onOpen={(session) => openSelectedSession(session, onClose)}
					onRestore={handleRestore}
				/>
			</div>
		</EditorialModal>
	);
}
