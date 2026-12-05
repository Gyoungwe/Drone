import type { LiteratureTranslateResult } from "@drone/shared";
import { type Dispatch, type SetStateAction, useCallback, useEffect } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { pushToast } from "../../stores/toasts";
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
	cwd: string | null,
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
			const nextPaper: OpenLiteraturePaper = {
				path: target.path,
				title,
				ext,
				cwd: target.cwd ?? cwd ?? undefined,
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
					cwd: nextPaper.cwd,
				}),
			);
		},
		[cwd, setCurrentPage, setHighlights, setNotes, setNumPages, setPaper, setRecent, t],
	);

	useEffect(() => {
		if (!literatureTarget) return;
		openPaper(literatureTarget);
		clearLiteratureTarget();
	}, [clearLiteratureTarget, literatureTarget, openPaper]);

	return openPaper;
}

export function useLiteratureNoteActions(
	paper: OpenLiteraturePaper | null,
	setNotes: Dispatch<SetStateAction<PinnedTranslationNote[]>>,
	setSideTab: (tab: LiteratureSideTab) => void,
) {
	const handlePinNote = useCallback(
		(payload: {
			sourceText: string;
			pageOrRange: string;
			mode: "translate" | "explain";
			result: LiteratureTranslateResult;
		}) => {
			if (!paper) return;
			const nextNote: PinnedTranslationNote = {
				id: `note_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
				path: paper.path,
				pageOrRange: payload.pageOrRange,
				mode: payload.mode,
				sourceText: payload.sourceText,
				translation: payload.result.translation,
				terms: payload.result.terms,
				modelUsed: payload.result.modelUsed,
				createdAt: Date.now(),
			};
			setNotes((prev) => {
				const next = [nextNote, ...prev];
				savePinnedNotes(paper.path, next);
				return next;
			});
			setSideTab("notes");
			pushToast("info", "literature.popover.pinned", payload.pageOrRange);
		},
		[paper, setNotes, setSideTab],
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

	return { handlePinNote, handleRemoveNote };
}

export function useLiteratureDispatchActions(
	cwd: string | null,
	paper: OpenLiteraturePaper | null,
	currentPage: number,
	openPaper: (target: { path: string; title?: string; page?: number; cwd?: string }) => void,
) {
	const t = useT();
	const pickLocalFile = useCallback(() => {
		void getPi()
			.pickPath("file", cwd ?? undefined)
			.then((picked) => {
				if (picked) openPaper({ path: picked, cwd: cwd ?? undefined });
			})
			.catch((error: unknown) => {
				pushToast(
					"error",
					"literature.toast.openFailed",
					error instanceof Error ? error.message : String(error),
				);
			});
	}, [cwd, openPaper]);

	const handleAskDragonfly = useCallback(
		(instruction?: string, selection?: { text: string; pageOrRange: string }) => {
			if (!paper) return;
			const loc = selection?.pageOrRange ?? (paper.ext === "PDF" ? `p.${currentPage}` : "MD");
			const parts = [`@${paper.path} (${loc})`];
			if (selection?.text) parts.push(`\n> ${selection.text.slice(0, 600)}`);
			parts.push(`\n${instruction ?? t("literature.side.actionDesign")}`);
			const promptText = parts.join("\n");
			void startBotSession("literature", paper.cwd ?? cwd ?? null).then((sessionId) => {
				if (sessionId)
					void getPi()
						.prompt(sessionId, promptText)
						.catch(() => undefined);
			});
			pushToast("info", "literature.toast.botSent", paper.title);
		},
		[cwd, currentPage, paper, t],
	);

	const handleSaveMemory = useCallback(
		(sourceText: string, pageOrRange: string, translation?: string) => {
			if (paper) saveLiteratureMemory(cwd ?? null, paper, sourceText, pageOrRange, translation);
		},
		[cwd, paper],
	);

	return { pickLocalFile, handleAskDragonfly, handleSaveMemory };
}
