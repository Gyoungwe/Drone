import "./literature-trail.css";
import { useRef } from "react";
import { useT } from "../../i18n";
import type { ReaderHighlight } from "../knowledge/types";
import { CountBadge, V2Button } from "../primitives";
import type { OpenLiteraturePaper } from "./LiteratureCanvas";
import { LiteratureDragonflyPane } from "./LiteratureDragonflyPane";
import { LiteratureOutlineBox } from "./LiteratureOutlineBox";
import { HighlightsSection, type TrailNoteActions, TrailNoteCard } from "./LiteratureTrailCards";
import type { PaperSection } from "./literature-sections";
import type { CompanionAnchor, PinnedTranslationNote } from "./literature-storage";
import { parsePageNum, useTrailFocus } from "./passage-jump";
import type { TrailOrder } from "./use-literature-prefs";
import type { TrailEntry } from "./use-reading-trail";

export type LiteratureSideTab = "notes" | "dragonfly";

export interface LiteratureSidePaneProps extends TrailNoteActions {
	tab: LiteratureSideTab;
	paper: OpenLiteraturePaper | null;
	currentPage: number;
	numPages: number | null;
	notes: readonly PinnedTranslationNote[];
	anchors: readonly CompanionAnchor[];
	trail: readonly TrailEntry[];
	sections: readonly PaperSection[];
	highlights: readonly ReaderHighlight[];
	trailOrder: TrailOrder;
	focus: { id: string; nonce: number } | null;
	companionSessionId: string | null;
	companionSending: boolean;
	/** 仅在开启「译」划词模式且非「全」对照模式时显示下方译文面板。 */
	showTranslationNotes: boolean;
	outlineExpandNonce?: number;
	onTrailOrder: (order: TrailOrder) => void;
	onFocusEntry: (entry: TrailEntry) => void;
	onJumpSection: (section: PaperSection) => void;
	onJumpPage: (page: number) => void;
	onRemoveHighlight: (id: string) => void;
	onSaveHighlightMemory: (item: ReaderHighlight) => void;
	onAskPrompt: (prompt: string) => void;
	onSendFollowUp: (text: string) => void;
	onAbortDragonfly: () => void;
	onOpenCompanionInChat: () => void;
}

function orderNotes(notes: readonly PinnedTranslationNote[], order: TrailOrder): PinnedTranslationNote[] {
	if (order === "reading") return notes.toSorted((a, b) => a.createdAt - b.createdAt);
	return notes.toSorted((a, b) => {
		const pa = parsePageNum(a.pageOrRange) ?? Number.MAX_SAFE_INTEGER;
		const pb = parsePageNum(b.pageOrRange) ?? Number.MAX_SAFE_INTEGER;
		return pa !== pb ? pa - pb : a.createdAt - b.createdAt;
	});
}

function NotesTab(props: LiteratureSidePaneProps) {
	const t = useT();
	const listRef = useRef<HTMLDivElement>(null);
	useTrailFocus(listRef, props.tab === "notes" ? props.focus : null);
	const seqById = new Map(props.trail.map((entry) => [entry.id, entry.seq]));
	const ordered = orderNotes(props.notes, props.trailOrder);
	const nextOrder: TrailOrder = props.trailOrder === "reading" ? "page" : "reading";
	return (
		<div ref={listRef} className="v2-lit-side" data-testid="lit-side-notes">
			<section className="v2-lit-side-group" aria-label={t("literature.side.notesHeading")}>
				<h3 className="v2-lit-side-heading">
					{t("literature.side.notesHeading")}
					{ordered.length > 0 && <CountBadge count={ordered.length} />}
					<V2Button
						variant="ghost"
						size="xs"
						className="v2-lit-order-btn"
						data-testid="lit-trail-order"
						data-order={props.trailOrder}
						title={t("literature.trail.orderHint")}
						onClick={() => props.onTrailOrder(nextOrder)}
					>
						{props.trailOrder === "reading"
							? t("literature.trail.orderReading")
							: t("literature.trail.orderPage")}
					</V2Button>
				</h3>
				{ordered.length === 0 ? (
					<p className="v2-lit-side-empty">{t("literature.side.notesEmpty")}</p>
				) : (
					<div className="v2-lit-note-list">
						{ordered.map((note) => (
							<TrailNoteCard key={note.id} note={note} seq={seqById.get(note.id) ?? 0} actions={props} />
						))}
					</div>
				)}
			</section>
			<HighlightsSection
				highlights={props.highlights}
				onJumpSource={props.onJumpSource}
				onRemoveHighlight={props.onRemoveHighlight}
				onSaveHighlightMemory={props.onSaveHighlightMemory}
			/>
		</div>
	);
}

/** 右栏：顶部常驻目录导览 + 「阅读记录 / 蜻蜓伴读」双页签内容。 */
export function LiteratureSidePane(props: LiteratureSidePaneProps) {
	return (
		<div className="v2-lit-side-stack">
			{props.paper && (
				<LiteratureOutlineBox
					trail={props.trail}
					sections={props.sections}
					isPdf={props.paper.ext === "PDF"}
					numPages={props.numPages}
					currentPage={props.currentPage}
					expandSectionsNonce={props.outlineExpandNonce}
					onFocusEntry={props.onFocusEntry}
					onJumpSource={props.onJumpSource}
					onJumpSection={props.onJumpSection}
					onJumpPage={props.onJumpPage}
				/>
			)}
			{props.tab === "dragonfly" ? (
				<LiteratureDragonflyPane
					key={props.paper?.path ?? "none"}
					paper={props.paper}
					sessionId={props.companionSessionId}
					sending={props.companionSending}
					anchors={props.anchors}
					trail={props.trail}
					focus={props.focus}
					onJumpSource={props.onJumpSource}
					onSendFollowUp={props.onSendFollowUp}
					onAbort={props.onAbortDragonfly}
					onOpenInChat={props.onOpenCompanionInChat}
					onQuickAsk={props.onAskPrompt}
				/>
			) : props.showTranslationNotes ? (
				<NotesTab {...props} />
			) : null}
		</div>
	);
}
