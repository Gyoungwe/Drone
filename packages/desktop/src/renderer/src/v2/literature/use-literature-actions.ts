import type { LiteratureTranslateMode, LiteratureTranslateResult } from "@drone/shared";
import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { getDailyDirCached, initDailyDir } from "../../lib/daily";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { startBotSession } from "../bot-session";
import type { ReaderHighlight } from "../knowledge/types";
import type { OpenLiteraturePaper } from "./LiteratureCanvas";
import type { LiteratureSideTab } from "./LiteratureSidePane";
import {
	derivePaperTitle,
	detectLiteratureExt,
	type PinnedTranslationNote,
	type RecentPaper,
	readPinnedNotes,
	recordRecentPaper,
	savePinnedNotes,
} from "./literature-storage";

function normalizePosixPath(input: string): string {
	const raw = input.replaceAll("\\", "/");
	const parts = raw.split("/");
	const stack: string[] = [];
	const leadingSlash = raw.startsWith("/");
	for (const part of parts) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (stack.length > 0 && stack.at(-1) !== "..") stack.pop();
			else if (!leadingSlash) stack.push("..");
			continue;
		}
		stack.push(part);
	}
	return `${leadingSlash ? "/" : ""}${stack.join("/")}`;
}

/** 仅当文献路径确实位于显式传入的项目目录内时保留项目 cwd，否则一律视为独立文献（不继承无关项目）。 */
export function resolveScopedPaperCwd(paperPath: string, candidateCwd?: string | null): string | undefined {
	const trimmed = candidateCwd?.trim();
	if (!trimmed) return undefined;
	const normCwd = normalizePosixPath(trimmed);
	const normPaper = normalizePosixPath(paperPath);
	if (!normCwd || normCwd === "/" || !normPaper.startsWith(`${normCwd}/`)) return undefined;
	return trimmed;
}

export function saveLiteratureMemory(
	cwd: string | null,
	paper: OpenLiteraturePaper,
	sourceText: string,
	pageOrRange: string,
	translation?: string,
) {
	const title = `${paper.title} (${pageOrRange})`.slice(0, 140);
	const body = translation
		? `${sourceText}\n\n${translation}\n\nSource: ${paper.path} (${pageOrRange})`
		: `${sourceText}\n\nSource: ${paper.path} (${pageOrRange})`;
	void getPi()
		.memoryCreate(cwd, {
			layer: cwd ? "project" : "global",
			kind: "file",
			title,
			description: `${paper.title} · ${pageOrRange}`.slice(0, 200),
			body,
			claim: "fact",
			type: "reference",
			sources: [{ kind: "note", ref: paper.path, label: title }],
		})
		.then(() => pushToast("info", "literature.toast.memorySaved", title))
		.catch((error: unknown) => {
			pushToast(
				"error",
				"literature.toast.memoryFailed",
				error instanceof Error ? error.message : String(error),
			);
		});
}

export function usePaperLoader(
	setPaper: (next: OpenLiteraturePaper) => void,
	setCurrentPage: (page: number) => void,
	setNumPages: (n: number | null) => void,
	setNotes: (notes: PinnedTranslationNote[]) => void,
	setHighlights: (items: readonly ReaderHighlight[]) => void,
	setRecent: (items: RecentPaper[]) => void,
) {
	const t = useT();
	const literatureTarget = useUiStore((s) => s.literatureTarget);
	const clearLiteratureTarget = useUiStore((s) => s.clearLiteratureTarget);

	const openPaper = useCallback(
		(target: { path: string; title?: string; page?: number; cwd?: string }) => {
			const ext = detectLiteratureExt(target.path);
			if (!ext) {
				pushToast("error", "literature.toast.openFailed", t("literature.empty.unsupportedFile"));
				return;
			}
			const title = derivePaperTitle(target.path, target.title);
			const scopedCwd = resolveScopedPaperCwd(target.path, target.cwd);
			const nextPaper: OpenLiteraturePaper = {
				path: target.path,
				title,
				ext,
				cwd: scopedCwd,
				initialPage: target.page,
			};
			setPaper(nextPaper);
			setCurrentPage(target.page ?? 1);
			setNumPages(null);
			setNotes(readPinnedNotes(target.path));
			setHighlights([]);
			setRecent(
				recordRecentPaper({
					path: target.path,
					title,
					ext,
					lastOpenedAt: Date.now(),
					lastPage: target.page,
					cwd: scopedCwd,
				}),
			);
		},
		[setCurrentPage, setHighlights, setNotes, setNumPages, setPaper, setRecent, t],
	);

	useEffect(() => {
		if (!literatureTarget) return;
		openPaper(literatureTarget);
		clearLiteratureTarget();
	}, [clearLiteratureTarget, literatureTarget, openPaper]);

	return openPaper;
}

export interface AutoNotePayload {
	sourceText: string;
	pageOrRange: string;
	mode: LiteratureTranslateMode;
	result: LiteratureTranslateResult;
}

export function useLiteratureNoteActions(
	paper: OpenLiteraturePaper | null,
	setNotes: Dispatch<SetStateAction<PinnedTranslationNote[]>>,
	setSideTab: (tab: LiteratureSideTab) => void,
	setSideOpen: (open: boolean) => void,
) {
	const upsertAutoNote = useCallback(
		(payload: AutoNotePayload) => {
			if (!paper) return;
			const trimmedSource = payload.sourceText.trim();
			if (!trimmedSource) return;
			const now = Date.now();
			setNotes((prev) => {
				const idx = prev.findIndex(
					(item) =>
						item.path === paper.path &&
						item.pageOrRange === payload.pageOrRange &&
						item.mode === payload.mode &&
						item.sourceText.trim() === trimmedSource,
				);
				const existing = idx >= 0 ? prev[idx] : undefined;
				const nextNote: PinnedTranslationNote = {
					id: existing ? existing.id : `note_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
					path: paper.path,
					pageOrRange: payload.pageOrRange,
					mode: payload.mode,
					sourceText: trimmedSource,
					translation: payload.result.translation,
					terms: payload.result.terms,
					modelUsed: payload.result.modelUsed,
					createdAt: now,
				};
				const rest = idx >= 0 ? prev.filter((_, i) => i !== idx) : prev;
				const next = [nextNote, ...rest];
				savePinnedNotes(paper.path, next);
				return next;
			});
			setSideOpen(true);
			setSideTab("notes");
		},
		[paper, setNotes, setSideOpen, setSideTab],
	);

	const handleRemoveNote = useCallback(
		(id: string) => {
			if (!paper) return;
			setNotes((prev) => {
				const next = prev.filter((item) => item.id !== id);
				savePinnedNotes(paper.path, next);
				return next;
			});
		},
		[paper, setNotes],
	);

	return { upsertAutoNote, handleRemoveNote };
}

async function resolveCompanionCwd(paper: OpenLiteraturePaper): Promise<string | null> {
	if (paper.cwd) return paper.cwd;
	return getDailyDirCached() ?? (await initDailyDir());
}

function adjustPaperSendCount(
	prev: Record<string, number>,
	path: string,
	delta: 1 | -1,
): Record<string, number> {
	const next = (prev[path] ?? 0) + delta;
	if (next > 0) return { ...prev, [path]: next };
	const { [path]: _done, ...rest } = prev;
	return rest;
}

function useCompanionSessionCreator(
	activePaperPath: string | null,
	companionSessionId: string | null,
	bindCompanionSession: (paperPath: string, sessionId: string) => void,
) {
	const creatingRef = useRef(new Map<string, Promise<string | undefined>>());
	return useCallback(
		async (activePaper: OpenLiteraturePaper): Promise<string | undefined> => {
			if (
				activePaper.path === activePaperPath &&
				companionSessionId !== null &&
				useSessionsStore.getState().sessions.some((s) => s.sessionId === companionSessionId)
			) {
				return companionSessionId;
			}
			const inflight = creatingRef.current.get(activePaper.path);
			if (inflight) return inflight;
			const work = (async () => {
				const targetCwd = await resolveCompanionCwd(activePaper);
				const sid = await startBotSession("literature", targetCwd, {
					navigate: false,
					activateInMainChat: false,
				});
				if (sid) bindCompanionSession(activePaper.path, sid);
				return sid;
			})().finally(() => {
				creatingRef.current.delete(activePaper.path);
			});
			creatingRef.current.set(activePaper.path, work);
			return work;
		},
		[activePaperPath, bindCompanionSession, companionSessionId],
	);
}

function useInlineCompanionSender(params: {
	activePaperPath: string | null;
	companionSessionId: string | null;
	bindCompanionSession: (paperPath: string, sessionId: string) => void;
	setSideTab: (tab: LiteratureSideTab) => void;
	setSideOpen: (open: boolean) => void;
}) {
	const { activePaperPath, companionSessionId, bindCompanionSession, setSideTab, setSideOpen } = params;
	const [sendingByPaper, setSendingByPaper] = useState<Record<string, number>>({});
	const ensureCompanionSession = useCompanionSessionCreator(
		activePaperPath,
		companionSessionId,
		bindCompanionSession,
	);

	const sendInlinePrompt = useCallback(
		async (activePaper: OpenLiteraturePaper, promptText: string) => {
			setSideOpen(true);
			setSideTab("dragonfly");
			setSendingByPaper((prev) => adjustPaperSendCount(prev, activePaper.path, 1));
			try {
				const sid = await ensureCompanionSession(activePaper);
				if (!sid) return;
				useTranscriptStore.getState().markAgentActive(sid, true);
				try {
					await getPi().prompt(sid, promptText);
				} catch {
					useTranscriptStore.getState().markAgentActive(sid, false);
				}
			} finally {
				setSendingByPaper((prev) => adjustPaperSendCount(prev, activePaper.path, -1));
			}
		},
		[ensureCompanionSession, setSideOpen, setSideTab],
	);

	const companionSending = activePaperPath !== null && (sendingByPaper[activePaperPath] ?? 0) > 0;
	return { companionSending, sendInlinePrompt };
}

function openCompanionSessionInChat(companionSessionId: string | null) {
	if (!companionSessionId) return;
	const sessions = useSessionsStore.getState();
	if (!sessions.sessions.some((s) => s.sessionId === companionSessionId)) return;
	sessions.switchSession(companionSessionId);
	useTranscriptStore.getState().markCompletionSeen(companionSessionId);
	useUiStore.getState().setView("chat");
}

function pickLiteratureFile(openPaper: (target: { path: string }) => void): void {
	void getPi()
		.pickPath("file")
		.then((picked) => {
			if (picked) openPaper({ path: picked });
		})
		.catch((error: unknown) => {
			pushToast(
				"error",
				"literature.toast.openFailed",
				error instanceof Error ? error.message : String(error),
			);
		});
}

function buildAskPrompt(
	paper: OpenLiteraturePaper,
	currentPage: number,
	fallbackInstruction: string,
	instruction?: string,
	selection?: { text: string; pageOrRange: string },
): string {
	const loc = selection?.pageOrRange ?? (paper.ext === "PDF" ? `p.${currentPage}` : "MD");
	const parts = [`@${paper.path} (${loc})`];
	if (selection?.text) parts.push(`\n> ${selection.text.slice(0, 600)}`);
	parts.push(`\n${instruction ?? fallbackInstruction}`);
	return parts.join("\n");
}

export function useLiteratureDispatchActions(params: {
	paper: OpenLiteraturePaper | null;
	currentPage: number;
	openPaper: (target: { path: string; title?: string; page?: number; cwd?: string }) => void;
	companionSessionId: string | null;
	bindCompanionSession: (paperPath: string, sessionId: string) => void;
	setSideTab: (tab: LiteratureSideTab) => void;
	setSideOpen: (open: boolean) => void;
}) {
	const { paper, currentPage, openPaper, companionSessionId } = params;
	const t = useT();
	const { companionSending, sendInlinePrompt } = useInlineCompanionSender({
		...params,
		activePaperPath: paper?.path ?? null,
	});
	const pickLocalFile = useCallback(() => pickLiteratureFile(openPaper), [openPaper]);
	const handleAskDragonfly = useCallback(
		(instruction?: string, selection?: { text: string; pageOrRange: string }) => {
			if (!paper) return;
			const fallback = t("literature.side.actionDesign");
			void sendInlinePrompt(paper, buildAskPrompt(paper, currentPage, fallback, instruction, selection));
		},
		[currentPage, paper, sendInlinePrompt, t],
	);
	const handleSendFollowUp = useCallback(
		(text: string) => {
			if (!paper) return;
			const live =
				companionSessionId !== null &&
				useSessionsStore.getState().sessions.some((s) => s.sessionId === companionSessionId);
			const loc = paper.ext === "PDF" ? `p.${currentPage}` : "MD";
			void sendInlinePrompt(paper, live ? text : `@${paper.path} (${loc})\n\n${text}`);
		},
		[companionSessionId, currentPage, paper, sendInlinePrompt],
	);
	const handleAbortDragonfly = useCallback(() => {
		if (companionSessionId)
			void getPi()
				.abort(companionSessionId)
				.catch(() => undefined);
	}, [companionSessionId]);
	const handleOpenCompanionInChat = useCallback(
		() => openCompanionSessionInChat(companionSessionId),
		[companionSessionId],
	);
	const handleSaveMemory = useCallback(
		(sourceText: string, pageOrRange: string, translation?: string) => {
			if (paper) saveLiteratureMemory(paper.cwd ?? null, paper, sourceText, pageOrRange, translation);
		},
		[paper],
	);
	return {
		companionSending,
		pickLocalFile,
		handleAskDragonfly,
		handleSendFollowUp,
		handleAbortDragonfly,
		handleOpenCompanionInChat,
		handleSaveMemory,
	};
}
