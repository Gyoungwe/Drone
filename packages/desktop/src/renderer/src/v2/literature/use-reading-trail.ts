import type { LiteratureTranslateMode } from "@drone/shared";
import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import type { ActiveSelection } from "../knowledge/use-reader-highlights";
import type { OpenLiteraturePaper } from "./LiteratureCanvas";
import type { LiteratureSideTab } from "./LiteratureSidePane";
import {
	type CompanionAnchor,
	type PinnedTranslationNote,
	readCompanionAnchors,
	readPinnedNotes,
	saveCompanionAnchors,
	savePinnedNotes,
} from "./literature-storage";
import { useTranslationModelStore } from "./translation-model-store";
import { requestLiteratureTranslation } from "./use-inline-translation";

/** 同一操作 2 秒内的完全重复触发视为抖动，其余一律按真实阅读顺序追加。 */
export const TRAIL_DEDUPE_MS = 2000;

export type TrailEntry =
	| { kind: "note"; seq: number; id: string; createdAt: number; note: PinnedTranslationNote }
	| { kind: "anchor"; seq: number; id: string; createdAt: number; anchor: CompanionAnchor };

/** 把译注与伴读锚点按时间先后合并为一条阅读足迹（#1, #2, …）。 */
export function buildReadingTrail(
	notes: readonly PinnedTranslationNote[],
	anchors: readonly CompanionAnchor[],
): TrailEntry[] {
	const merged = [
		...notes.map((note) => ({ kind: "note" as const, id: note.id, createdAt: note.createdAt, note })),
		...anchors.map((anchor) => ({
			kind: "anchor" as const,
			id: anchor.id,
			createdAt: anchor.createdAt,
			anchor,
		})),
	].toSorted((a, b) => a.createdAt - b.createdAt);
	return merged.map((entry, index) => ({ ...entry, seq: index + 1 }));
}

function makeId(prefix: string): string {
	return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function useDebounceGate() {
	const lastRef = useRef<{ key: string; at: number } | null>(null);
	return useCallback((key: string) => {
		const now = Date.now();
		const last = lastRef.current;
		if (last && last.key === key && now - last.at < TRAIL_DEDUPE_MS) return false;
		lastRef.current = { key, at: now };
		return true;
	}, []);
}

function useTranslationRunner(
	paperRef: { current: OpenLiteraturePaper | null },
	setNotes: (fn: (prev: PinnedTranslationNote[]) => PinnedTranslationNote[]) => void,
) {
	const modelRef = useTranslationModelStore((s) => s.modelRef);
	return useCallback(
		(note: PinnedTranslationNote, bypassCache: boolean) => {
			const settle = (patch: Partial<PinnedTranslationNote>) => {
				if (paperRef.current?.path !== note.path) {
					if (!patch.status)
						savePinnedNotes(note.path, [...readPinnedNotes(note.path), { ...note, ...patch }]);
					return;
				}
				setNotes((prev) => {
					const next = prev.map((item) => (item.id === note.id ? { ...item, ...patch } : item));
					savePinnedNotes(note.path, next);
					return next;
				});
			};
			requestLiteratureTranslation({
				text: note.sourceText,
				mode: note.mode,
				modelRef,
				title: paperRef.current?.title,
				bypassCache,
			})
				.then((result) =>
					settle({
						translation: result.translation,
						terms: result.terms,
						modelUsed: result.modelUsed,
						status: undefined,
						error: undefined,
					}),
				)
				.catch((reason: unknown) =>
					settle({ status: "error", error: reason instanceof Error ? reason.message : String(reason) }),
				);
		},
		[modelRef, paperRef, setNotes],
	);
}

type PaperRef = { current: OpenLiteraturePaper | null };
type Gate = (key: string) => boolean;

function useTrailStore(paper: OpenLiteraturePaper | null) {
	const [notes, setNotes] = useState<PinnedTranslationNote[]>(() =>
		paper ? readPinnedNotes(paper.path) : [],
	);
	const [anchors, setAnchors] = useState<CompanionAnchor[]>(() =>
		paper ? readCompanionAnchors(paper.path) : [],
	);
	const [focus, setFocus] = useState<{ id: string; nonce: number } | null>(null);
	const paperPath = paper?.path ?? null;
	useEffect(() => {
		setNotes(paperPath ? readPinnedNotes(paperPath) : []);
		setAnchors(paperPath ? readCompanionAnchors(paperPath) : []);
		setFocus(null);
	}, [paperPath]);
	const focusEntry = useCallback(
		(id: string) => setFocus((prev) => ({ id, nonce: (prev?.nonce ?? 0) + 1 })),
		[],
	);
	return { notes, setNotes, anchors, setAnchors, focus, focusEntry };
}

function useNoteActions(params: {
	paperRef: PaperRef;
	notes: PinnedTranslationNote[];
	setNotes: Dispatch<SetStateAction<PinnedTranslationNote[]>>;
	gate: Gate;
	onPending: (id: string) => void;
}) {
	const { paperRef, notes, setNotes, gate, onPending } = params;
	const notesRef = useRef(notes);
	notesRef.current = notes;
	const run = useTranslationRunner(paperRef, setNotes);
	const translate = useCallback(
		(selection: ActiveSelection, mode: LiteratureTranslateMode) => {
			const active = paperRef.current;
			const sourceText = selection.text.trim();
			if (!active || !sourceText || !gate(`t|${mode}|${selection.pageOrRange}|${sourceText}`)) return;
			const note: PinnedTranslationNote = {
				id: makeId("note"),
				path: active.path,
				pageOrRange: selection.pageOrRange,
				mode,
				sourceText,
				translation: "",
				terms: [],
				modelUsed: "",
				createdAt: Date.now(),
				status: "pending",
			};
			setNotes((prev) => [...prev, note]);
			onPending(note.id);
			run(note, false);
		},
		[gate, onPending, paperRef, run, setNotes],
	);
	const retryNote = useCallback(
		(id: string) => {
			const note = notesRef.current.find((item) => item.id === id);
			if (!note) return;
			setNotes((prev) =>
				prev.map((item) => (item.id === id ? { ...item, status: "pending", error: undefined } : item)),
			);
			run(note, true);
		},
		[run, setNotes],
	);
	return { translate, retryNote };
}

function useTrailMutations(paperRef: PaperRef, store: ReturnType<typeof useTrailStore>, gate: Gate) {
	const { setNotes, setAnchors } = store;
	const removeNote = useCallback(
		(id: string) => {
			const active = paperRef.current;
			if (!active) return;
			setNotes((prev) => {
				const next = prev.filter((item) => item.id !== id);
				savePinnedNotes(active.path, next);
				return next;
			});
		},
		[paperRef, setNotes],
	);
	const recordAnchor = useCallback(
		(input: Pick<CompanionAnchor, "pageOrRange" | "sourceText" | "prompt" | "promptText">) => {
			const active = paperRef.current;
			if (!active || !gate(`a|${input.pageOrRange}|${input.sourceText}|${input.prompt}`)) return;
			const anchor: CompanionAnchor = {
				...input,
				id: makeId("anchor"),
				path: active.path,
				createdAt: Date.now(),
			};
			setAnchors((prev) => {
				const next = [...prev, anchor];
				saveCompanionAnchors(active.path, next);
				return next;
			});
		},
		[gate, paperRef, setAnchors],
	);
	return { removeNote, recordAnchor };
}

/** 文献页阅读足迹：划词译注（实时流式卡片）+ 蜻蜓伴读锚点，均按阅读先后顺序持久化。 */
export function useReadingTrail(params: {
	paper: OpenLiteraturePaper | null;
	setSideTab: (tab: LiteratureSideTab) => void;
	setSideOpen: (open: boolean) => void;
}) {
	const { paper, setSideTab, setSideOpen } = params;
	const paperRef = useRef(paper);
	paperRef.current = paper;
	const store = useTrailStore(paper);
	const gate = useDebounceGate();
	const { focusEntry } = store;
	const onPending = useCallback(
		(id: string) => {
			setSideOpen(true);
			setSideTab("notes");
			focusEntry(id);
		},
		[focusEntry, setSideOpen, setSideTab],
	);
	const noteActions = useNoteActions({
		paperRef,
		notes: store.notes,
		setNotes: store.setNotes,
		gate,
		onPending,
	});
	const mutations = useTrailMutations(paperRef, store, gate);
	return {
		notes: store.notes,
		anchors: store.anchors,
		focus: store.focus,
		focusEntry,
		...noteActions,
		...mutations,
	};
}
