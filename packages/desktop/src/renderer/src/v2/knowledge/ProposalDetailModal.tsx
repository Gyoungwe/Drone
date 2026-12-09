import type { PendingMemoryProposal } from "@drone/shared";
import { useEffect, useState } from "react";
import { formatRunTime } from "../../components/bots/bot-format";
import { StaticMarkdown } from "../../components/StaticMarkdown";
import { useT } from "../../i18n";
import { EditorialModal, MetaTag, Segmented, V2Button } from "../primitives";
import {
	formatTargets,
	type ProposalOverrides,
	resolveProposalDraft,
	resolveProposalSource,
	type TargetLayer,
} from "./memory-proposal-actions";

type ViewMode = "preview" | "edit";

export interface ProposalDetailModalProps {
	proposal: PendingMemoryProposal | null;
	projectCwd: string | null;
	sessionName?: string;
	busyTarget?: TargetLayer;
	disabled: boolean;
	onClose: () => void;
	onAccept: (layer: TargetLayer, overrides: ProposalOverrides) => void;
	onReject: () => void;
}

function ProposalEditFields({
	title,
	content,
	onTitleChange,
	onContentChange,
}: {
	title: string;
	content: string;
	onTitleChange: (next: string) => void;
	onContentChange: (next: string) => void;
}) {
	const t = useT();
	return (
		<div className="v2-mem-proposal-modal-edit" data-testid="memory-proposal-detail-edit">
			<label className="v2-mem-proposal-field-label">
				<span>{t("memoryPage.fieldTitle")}</span>
				<input
					className="v2-mem-proposal-input"
					data-testid="memory-proposal-edit-title"
					maxLength={160}
					placeholder={t("memoryPage.proposal.titlePlaceholder")}
					value={title}
					onChange={(e) => onTitleChange(e.target.value)}
				/>
			</label>
			<label className="v2-mem-proposal-field-label">
				<span>{t("memoryPage.fieldBody")}</span>
				<textarea
					className="v2-mem-proposal-textarea"
					data-testid="memory-proposal-edit-content"
					maxLength={20000}
					placeholder={t("memoryPage.proposal.contentPlaceholder")}
					value={content}
					onChange={(e) => onContentChange(e.target.value)}
				/>
			</label>
		</div>
	);
}

function ProposalModalBody(props: {
	proposal: PendingMemoryProposal;
	mode: ViewMode;
	title: string;
	content: string;
	onModeChange: (next: ViewMode) => void;
	onTitleChange: (next: string) => void;
	onContentChange: (next: string) => void;
	sourceLabel: string | null;
	targets: string;
	timeLabel: string | null;
	shortId: string;
}) {
	const t = useT();
	return (
		<div className="v2-mem-proposal-modal">
			<div className="v2-mem-proposal-modal-bar">
				<div className="v2-mem-proposal-modal-meta" title={props.proposal.traceId}>
					{props.sourceLabel && <span className="v2-mem-proposal-source">{props.sourceLabel}</span>}
					{props.targets && <span>{t("memoryPage.proposal.targets", { targets: props.targets })}</span>}
					{props.timeLabel && <span className="v2-mem-proposal-time">{props.timeLabel}</span>}
					<MetaTag title={props.proposal.traceId}>
						{t("memoryPage.v2.memory.proposalTrace", { id: props.shortId })}
					</MetaTag>
				</div>
				<Segmented
					size="sm"
					label={t("memoryPage.proposal.detailModalTitle")}
					value={props.mode}
					options={[
						{ value: "preview" as ViewMode, label: t("memoryPage.proposal.modePreview") },
						{ value: "edit" as ViewMode, label: t("memoryPage.proposal.modeEdit") },
					]}
					onChange={props.onModeChange}
				/>
			</div>
			{props.mode === "preview" ? (
				<div className="v2-mem-proposal-modal-preview" data-testid="memory-proposal-detail-preview">
					<h3 className="v2-mem-proposal-modal-heading" data-testid="memory-proposal-detail-title">
						{props.title}
					</h3>
					<div className="v2-mem-proposal-modal-md markdown-body select-text">
						{props.content.trim() ? (
							<StaticMarkdown content={props.content} />
						) : (
							<p className="v2-mem-proposal-modal-empty">{t("memoryPage.proposal.emptyContent")}</p>
						)}
					</div>
				</div>
			) : (
				<ProposalEditFields
					title={props.title}
					content={props.content}
					onTitleChange={props.onTitleChange}
					onContentChange={props.onContentChange}
				/>
			)}
		</div>
	);
}

function ProposalModalFooter({
	shortId,
	hasProject,
	busyTarget,
	disabled,
	canSave,
	onAccept,
	onReject,
}: {
	shortId: string;
	hasProject: boolean;
	busyTarget?: TargetLayer;
	disabled: boolean;
	canSave: boolean;
	onAccept: (layer: TargetLayer) => void;
	onReject: () => void;
}) {
	const t = useT();
	return (
		<div className="v2-mem-proposal-modal-actions">
			<V2Button
				variant="ghost"
				size="md"
				disabled={disabled}
				onClick={onReject}
				data-testid={`memory-proposal-detail-reject-${shortId}`}
			>
				{t("memoryPage.proposal.reject")}
			</V2Button>
			<V2Button
				variant={hasProject ? "secondary" : "primary"}
				size="md"
				disabled={disabled || !canSave}
				onClick={() => onAccept("global")}
				data-testid={`memory-proposal-detail-accept-global-${shortId}`}
			>
				{busyTarget === "global" ? t("memoryPage.proposal.accepting") : t("memoryPage.proposal.acceptGlobal")}
			</V2Button>
			{hasProject && (
				<V2Button
					variant="primary"
					size="md"
					disabled={disabled || !canSave}
					onClick={() => onAccept("project")}
					data-testid={`memory-proposal-detail-accept-project-${shortId}`}
				>
					{busyTarget === "project"
						? t("memoryPage.proposal.accepting")
						: t("memoryPage.proposal.acceptProject")}
				</V2Button>
			)}
		</div>
	);
}

/** 沉淀提案完整详情与采纳前微调弹窗（复用 EditorialModal / Segmented / StaticMarkdown / V2Button / MetaTag）。 */
export function ProposalDetailModal({
	proposal,
	projectCwd,
	sessionName,
	busyTarget,
	disabled,
	onClose,
	onAccept,
	onReject,
}: ProposalDetailModalProps) {
	const t = useT();
	const [mode, setMode] = useState<ViewMode>("preview");
	const [title, setTitle] = useState("");
	const [content, setContent] = useState("");

	useEffect(() => {
		if (!proposal) return;
		const draft = resolveProposalDraft(proposal, t);
		setTitle(draft.title);
		setContent(proposal.suggestedContent?.trim() || draft.body);
		setMode("preview");
	}, [proposal, t]);

	if (!proposal) return null;

	const shortId = proposal.traceId.slice(0, 8);
	const targets = formatTargets(proposal, t);
	const canSave = title.trim().length > 0 || content.trim().length > 0;
	const overrides: ProposalOverrides = { title, content };

	return (
		<EditorialModal
			open
			size="lg"
			onClose={disabled ? undefined : onClose}
			title={t("memoryPage.proposal.detailModalTitle")}
			subtitle={
				targets ? t("memoryPage.v2.memory.proposalTitle", { targets }) : t("memoryPage.proposal.title")
			}
			testId={`memory-proposal-detail-modal-${shortId}`}
			className="v2-mem-proposal-dialog"
			footer={
				<ProposalModalFooter
					shortId={shortId}
					hasProject={Boolean(projectCwd)}
					busyTarget={busyTarget}
					disabled={disabled}
					canSave={canSave}
					onAccept={(layer) => onAccept(layer, overrides)}
					onReject={onReject}
				/>
			}
		>
			<ProposalModalBody
				proposal={proposal}
				mode={mode}
				title={title}
				content={content}
				onModeChange={setMode}
				onTitleChange={setTitle}
				onContentChange={setContent}
				sourceLabel={resolveProposalSource(proposal, sessionName, t)}
				targets={targets}
				timeLabel={proposal.createdAt ? formatRunTime(proposal.createdAt) : null}
				shortId={shortId}
			/>
		</EditorialModal>
	);
}
