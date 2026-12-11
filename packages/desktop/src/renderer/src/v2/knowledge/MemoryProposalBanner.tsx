import type { PendingMemoryProposal } from "@drone/shared";
import { type MouseEvent, useLayoutEffect, useState } from "react";
import { formatRunTime } from "../../components/bots/bot-format";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { InlineBanner, MetaTag, V2Button } from "../primitives";
import {
	formatTargets,
	type ProposalOverrides,
	resolveProjectCwd,
	resolveProposalSource,
	type TargetLayer,
	usePendingMemoryProposals,
	usePendingProposalCount,
} from "./memory-proposal-actions";
import { ProposalDetailModal } from "./ProposalDetailModal";
import "./memory-proposal-banner.css";

export { usePendingProposalCount };

const DEFAULT_COMPACT_PROPOSALS = 3;

function ProposalActions({
	shortId,
	hasProject,
	busyTarget,
	disabled,
	compact,
	onOpen,
	onAccept,
	onReject,
}: {
	shortId: string;
	hasProject: boolean;
	busyTarget?: TargetLayer;
	disabled: boolean;
	compact: boolean;
	onOpen: () => void;
	onAccept: (layer: TargetLayer) => void;
	onReject: () => void;
}) {
	const t = useT();
	const btnSize = compact ? "xs" : "sm";
	const stop = (fn: () => void) => (e: MouseEvent) => {
		e.stopPropagation();
		fn();
	};
	return (
		<div className="v2-mem-proposal-actions">
			<V2Button
				variant="ghost"
				size="xs"
				disabled={disabled}
				onClick={stop(onOpen)}
				data-testid={`memory-proposal-detail-${shortId}`}
			>
				{t("memoryPage.proposal.viewDetail")}
			</V2Button>
			<V2Button
				variant="ghost"
				size={btnSize}
				disabled={disabled}
				onClick={stop(onReject)}
				data-testid={`memory-proposal-reject-${shortId}`}
			>
				{t("memoryPage.proposal.reject")}
			</V2Button>
			<V2Button
				variant={hasProject ? "secondary" : "primary"}
				size={btnSize}
				disabled={disabled}
				onClick={stop(() => onAccept("global"))}
				data-testid={`memory-proposal-accept-global-${shortId}`}
			>
				{busyTarget === "global" ? t("memoryPage.proposal.accepting") : t("memoryPage.proposal.acceptGlobal")}
			</V2Button>
			{hasProject && (
				<V2Button
					variant="primary"
					size={btnSize}
					disabled={disabled}
					onClick={stop(() => onAccept("project"))}
					data-testid={`memory-proposal-accept-project-${shortId}`}
				>
					{busyTarget === "project"
						? t("memoryPage.proposal.accepting")
						: t("memoryPage.proposal.acceptProject")}
				</V2Button>
			)}
		</div>
	);
}

function ProposalItem({
	proposal,
	projectCwd,
	sessionName,
	busyTarget,
	disabled,
	compact,
	onOpen,
	onAccept,
	onReject,
}: {
	proposal: PendingMemoryProposal;
	projectCwd: string | null;
	sessionName?: string;
	busyTarget?: TargetLayer;
	disabled: boolean;
	compact: boolean;
	onOpen: () => void;
	onAccept: (layer: TargetLayer) => void;
	onReject: () => void;
}) {
	const t = useT();
	const shortId = proposal.traceId.slice(0, 8);
	const targets = formatTargets(proposal, t);
	const sourceLabel = resolveProposalSource(proposal, sessionName, t);
	const timeLabel = proposal.createdAt ? formatRunTime(proposal.createdAt) : null;
	const suggestedTitle = proposal.suggestedTitle?.trim();
	const suggestedContent = proposal.suggestedContent?.trim();
	return (
		<InlineBanner
			tone="info"
			className={compact ? "v2-mem-proposal-card is-compact" : "v2-mem-proposal-card"}
			testId={`memory-proposal-card-${shortId}`}
			title={
				<span className="v2-mem-proposal-head" title={proposal.traceId}>
					<span>
						{targets ? t("memoryPage.v2.memory.proposalTitle", { targets }) : t("memoryPage.proposal.title")}
					</span>
					{timeLabel && <span className="v2-mem-proposal-time">{timeLabel}</span>}
				</span>
			}
			actions={
				<ProposalActions
					shortId={shortId}
					hasProject={Boolean(projectCwd)}
					busyTarget={busyTarget}
					disabled={disabled}
					compact={compact}
					onOpen={onOpen}
					onAccept={onAccept}
					onReject={onReject}
				/>
			}
		>
			<button
				type="button"
				className="v2-mem-proposal-body-trigger"
				data-testid={`memory-proposal-open-${shortId}`}
				aria-label={suggestedTitle || t("memoryPage.proposal.viewDetail")}
				onClick={onOpen}
			>
				{(suggestedTitle || suggestedContent) && (
					<span className="v2-mem-proposal-draft">
						{suggestedTitle && (
							<span className="v2-mem-proposal-title" data-testid={`memory-proposal-title-${shortId}`}>
								{suggestedTitle}
							</span>
						)}
						{suggestedContent && (
							<span className="v2-mem-proposal-preview" data-testid={`memory-proposal-preview-${shortId}`}>
								{suggestedContent}
							</span>
						)}
					</span>
				)}
				<span className="v2-mem-proposal-meta" title={proposal.traceId}>
					<span className="v2-mem-proposal-source">
						{sourceLabel ? `${sourceLabel} · ` : ""}
						{t("memoryPage.proposal.targets", { targets })}
					</span>
					<MetaTag className="v2-mem-proposal-trace" title={proposal.traceId}>
						{t("memoryPage.v2.memory.proposalTrace", { id: shortId })}
					</MetaTag>
				</span>
			</button>
		</InlineBanner>
	);
}

/**
 * Jev 记忆沉淀待确认提案横幅（复用 InlineBanner / V2Button 8px / MetaTag / EditorialModal）。
 * 支持点击展开完整详情与编辑微调，直达「采纳到项目 / 采纳到全局」写入正式文件记忆并强制写后回读核验。
 */
export function MemoryProposalBanner({
	cwd,
	compact = false,
	onAccepted,
	onCountChange,
}: {
	cwd?: string | null;
	compact?: boolean;
	onAccepted?: () => void | Promise<void>;
	onCountChange?: (count: number) => void;
}) {
	const t = useT();
	const { visible, busy, resolve } = usePendingMemoryProposals(cwd, onAccepted);
	const sessions = useSessionsStore((s) => s.sessions);
	const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null);
	const [showAllProposals, setShowAllProposals] = useState(false);
	useLayoutEffect(() => {
		onCountChange?.(visible.length);
	}, [visible.length, onCountChange]);
	if (visible.length === 0) return null;
	const nameById = new Map(sessions.map((s) => [s.sessionId, s.name]));
	const selectedProposal = selectedTraceId
		? (visible.find((item) => item.traceId === selectedTraceId) ?? null)
		: null;
	const shownProposals = showAllProposals ? visible : visible.slice(0, DEFAULT_COMPACT_PROPOSALS);

	const handleModalAccept = async (layer: TargetLayer, overrides: ProposalOverrides) => {
		if (!selectedProposal) return;
		const ok = await resolve(selectedProposal, "accepted", layer, overrides);
		if (ok) setSelectedTraceId(null);
	};

	const handleModalReject = async () => {
		if (!selectedProposal) return;
		if (await resolve(selectedProposal, "rejected")) setSelectedTraceId(null);
	};

	return (
		<>
			<div
				className="v2-mem-proposal-list"
				data-compact={compact ? "true" : undefined}
				data-expanded={showAllProposals ? "true" : undefined}
				data-testid="memory-proposal-list"
			>
				{shownProposals.map((proposal) => (
					<ProposalItem
						key={proposal.traceId}
						proposal={proposal}
						projectCwd={resolveProjectCwd(proposal, cwd)}
						sessionName={nameById.get(proposal.sessionId)}
						busyTarget={busy?.traceId === proposal.traceId ? busy.target : undefined}
						disabled={busy !== null}
						compact={compact}
						onOpen={() => setSelectedTraceId(proposal.traceId)}
						onAccept={(layer) => void resolve(proposal, "accepted", layer)}
						onReject={() => void resolve(proposal, "rejected")}
					/>
				))}
			</div>
			{visible.length > DEFAULT_COMPACT_PROPOSALS && (
				<V2Button
					variant="ghost"
					size="xs"
					aria-expanded={showAllProposals}
					data-testid="memory-proposal-toggle-all"
					onClick={() => setShowAllProposals((current) => !current)}
				>
					{showAllProposals
						? t("message.v2.panel.proposalHide")
						: t("message.v2.panel.proposalShowAll", { count: visible.length - DEFAULT_COMPACT_PROPOSALS })}
				</V2Button>
			)}
			<ProposalDetailModal
				proposal={selectedProposal}
				projectCwd={selectedProposal ? resolveProjectCwd(selectedProposal, cwd) : null}
				sessionName={selectedProposal ? nameById.get(selectedProposal.sessionId) : undefined}
				busyTarget={selectedProposal && busy?.traceId === selectedProposal.traceId ? busy.target : undefined}
				disabled={busy !== null}
				onClose={() => setSelectedTraceId(null)}
				onAccept={(layer, overrides) => void handleModalAccept(layer, overrides)}
				onReject={() => void handleModalReject()}
			/>
		</>
	);
}
