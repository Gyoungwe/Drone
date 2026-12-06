import type { KnowledgePreviewReviewView, KnowledgeReviewItemView } from "@drone/shared";
import { useCallback, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { stripIpcErrorPrefix } from "../../lib/format";
import { pushToast } from "../../stores/toasts";
import { StatusChip, StreamBar } from "../settings/parts";

const errMsg = (e: unknown) => stripIpcErrorPrefix(e instanceof Error ? e.message : String(e));

export interface WikiReviewsTabProps {
	revision: number | null;
	cwd?: string;
	onMutated: () => void;
}

function WikiReviewDetail({
	preview,
	busy,
	onDecide,
}: {
	preview: KnowledgePreviewReviewView;
	busy: boolean;
	onDecide: (action: "reviewApply" | "reviewReject") => void;
}) {
	const t = useT();
	return (
		<div className="v2-kn-diff-pane">
			<div className="v2-kn-diff-head">
				<span className="v2-kn-mono">{preview.path}</span>
				<StatusChip tone={preview.canApply ? "ok" : "warn"}>
					{t(preview.canApply ? "memoryPage.v2.tidy.reviewReady" : "memoryPage.v2.tidy.reviewStale")}
				</StatusChip>
			</div>
			<div className="v2-kn-review-body">
				<p className="v2-kn-review-rationale">{preview.rationale}</p>
				{preview.sources.length > 0 && (
					<div className="v2-kn-onboard-chips">
						{preview.sources.map((src) => (
							<span key={`${src.path}:${src.startLine}`} className="v2-kn-onboard-chip">
								{src.path} L{src.startLine}–{src.endLine}
							</span>
						))}
					</div>
				)}
				<pre className="v2-kn-skel-pre">{preview.after}</pre>
			</div>
			<div className="v2-kn-modal-foot">
				<button
					type="button"
					className="v2-cap-btn"
					disabled={busy}
					onClick={() => onDecide("reviewReject")}
					data-testid="v2-kn-review-reject"
				>
					{t("memoryPage.v2.tidy.reviewRejectBtn")}
				</button>
				<button
					type="button"
					className="v2-cap-btn is-primary"
					disabled={busy || !preview.canApply}
					onClick={() => onDecide("reviewApply")}
					data-testid="v2-kn-review-apply"
				>
					{t("memoryPage.v2.tidy.reviewApplyBtn")}
				</button>
			</div>
		</div>
	);
}

function useWikiReviewsState(revision: number | null, cwd: string | undefined, onMutated: () => void) {
	const [items, setItems] = useState<KnowledgeReviewItemView[]>([]);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [preview, setPreview] = useState<KnowledgePreviewReviewView | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const loadList = useCallback(async () => {
		if (revision === null) return;
		setBusy(true);
		setError(null);
		try {
			const res = (await getPi().knowledgeRead({
				query: "reviews",
				input: { revision, offset: 0, limit: 50 },
				...(cwd ? { cwd } : {}),
			})) as { items?: KnowledgeReviewItemView[] };
			const list = Array.isArray(res?.items) ? res.items : [];
			setItems(list);
			setSelectedId((prev) => (prev && list.some((i) => i.id === prev) ? prev : (list[0]?.id ?? null)));
		} catch (e) {
			setError(errMsg(e));
		} finally {
			setBusy(false);
		}
	}, [revision, cwd]);

	useEffect(() => {
		void loadList();
	}, [loadList]);

	const activeItem = items.find((i) => i.id === selectedId) ?? null;

	useEffect(() => {
		if (!activeItem || revision === null) return setPreview(null);
		let live = true;
		void getPi()
			.knowledgeRead({
				query: "previewReview",
				input: { revision, id: activeItem.id, expectedProposalHash: activeItem.proposalHash },
				...(cwd ? { cwd } : {}),
			})
			.then(
				(res) => {
					if (live) setPreview(res as KnowledgePreviewReviewView);
				},
				(e) => {
					if (live) setError(errMsg(e));
				},
			);
		return () => {
			live = false;
		};
	}, [activeItem, revision, cwd]);

	const decide = async (action: "reviewApply" | "reviewReject") => {
		if (!activeItem || revision === null) return;
		setBusy(true);
		setError(null);
		try {
			await getPi().knowledgeAct({
				action,
				input: { revision, id: activeItem.id, expectedProposalHash: activeItem.proposalHash },
				...(cwd ? { cwd } : {}),
			});
			pushToast(
				"info",
				action === "reviewApply"
					? "memoryPage.v2.tidy.reviewAppliedToast"
					: "memoryPage.v2.tidy.reviewRejectedToast",
				activeItem.path,
			);
			await loadList();
			onMutated();
		} catch (e) {
			setError(errMsg(e));
		} finally {
			setBusy(false);
		}
	};

	return { items, selectedId, setSelectedId, preview, busy, error, decide };
}

/** Wiki 候选审核页签：左侧待审列表，右侧目标路径、修订理由、证据来源与正文对比，一键采纳或驳回。 */
export function WikiReviewsTab({ revision, cwd, onMutated }: WikiReviewsTabProps) {
	const t = useT();
	const s = useWikiReviewsState(revision, cwd, onMutated);
	return (
		<div className="v2-kn-tidy-tab" data-testid="v2-kn-reviews-tab">
			<StreamBar active={s.busy} />
			{s.error && (
				<p role="alert" className="v2-cap-note">
					{s.error}
				</p>
			)}
			{s.items.length === 0 ? (
				<div className="v2-kn-empty">{t("memoryPage.v2.tidy.emptyReviews")}</div>
			) : (
				<div className="v2-kn-tidy-split">
					<div className="v2-kn-tidy-list">
						{s.items.map((item) => (
							<button
								key={item.id}
								type="button"
								className={`v2-kn-tidy-file v2-kn-tidy-file-btn${item.id === s.selectedId ? " is-selected" : ""}`}
								onClick={() => s.setSelectedId(item.id)}
							>
								<span>{item.title || item.path}</span>
								<span className="v2-kn-mono">{item.path}</span>
							</button>
						))}
					</div>
					{s.preview && (
						<WikiReviewDetail
							preview={s.preview}
							busy={s.busy}
							onDecide={(action) => void s.decide(action)}
						/>
					)}
				</div>
			)}
		</div>
	);
}
