import type { PendingMemoryProposal } from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { formatRunTime } from "../../components/bots/bot-format";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { InlineBanner, MetaTag, V2Button } from "../primitives";
import "./memory-proposal-banner.css";

function formatTargets(proposal: PendingMemoryProposal, t: ReturnType<typeof useT>): string {
	return [
		proposal.worthMemory ? t("memoryPage.proposal.targetMemory") : "",
		proposal.worthVault ? t("memoryPage.proposal.targetVault") : "",
	]
		.filter(Boolean)
		.join(" / ");
}

async function persistAcceptedProposal(
	proposal: PendingMemoryProposal,
	cwd: string | null | undefined,
	t: ReturnType<typeof useT>,
): Promise<void> {
	const pi = getPi();
	if (!proposal.worthMemory || typeof pi.memoryCreate !== "function") return;
	const targetCwd = proposal.cwd || cwd || null;
	const shortId = proposal.traceId.slice(0, 8);
	const suggestedTitle = proposal.suggestedTitle?.trim();
	const suggestedContent = proposal.suggestedContent?.trim();
	const title = suggestedTitle || t("memoryPage.proposal.noteTitle", { id: shortId });
	const body =
		suggestedContent ||
		t("memoryPage.proposal.noteBody", {
			session: proposal.sessionId || "-",
			targets: formatTargets(proposal, t),
		});
	await pi.memoryCreate(targetCwd, {
		layer: targetCwd ? "project" : "global",
		kind: "note",
		title,
		body,
		claim: "judgment",
	});
}

function usePendingMemoryProposals(cwd?: string | null, onAccepted?: () => void | Promise<void>) {
	const t = useT();
	const [proposals, setProposals] = useState<readonly PendingMemoryProposal[]>([]);
	const [busyId, setBusyId] = useState<string | null>(null);
	const busyRef = useRef(false);
	const persistedRef = useRef(new Set<string>());
	const mountedRef = useRef(true);

	const loadProposals = useCallback(async () => {
		const pi = getPi();
		if (typeof pi.listPendingMemoryProposals !== "function") return;
		const items = await pi.listPendingMemoryProposals().catch(() => []);
		if (mountedRef.current) setProposals(items);
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		void loadProposals();
		return () => {
			mountedRef.current = false;
		};
	}, [loadProposals]);

	const resolve = async (proposal: PendingMemoryProposal, action: "accepted" | "rejected") => {
		if (busyRef.current) return;
		busyRef.current = true;
		setBusyId(proposal.traceId);
		try {
			const pi = getPi();
			if (action === "accepted" && !persistedRef.current.has(proposal.traceId)) {
				await persistAcceptedProposal(proposal, cwd, t);
				persistedRef.current.add(proposal.traceId);
			}
			if (typeof pi.resolveDecisionOutcome === "function") {
				await pi.resolveDecisionOutcome({
					question: "memory-write-gate.v1",
					traceId: proposal.traceId,
					userAction: action,
				});
			}
			persistedRef.current.delete(proposal.traceId);
			if (mountedRef.current) {
				setProposals((prev) => prev.filter((item) => item.traceId !== proposal.traceId));
			}
			pushToast(
				"info",
				action === "accepted" ? "memoryPage.proposal.acceptedToast" : "memoryPage.proposal.rejectedToast",
			);
			if (action === "accepted") await onAccepted?.();
		} catch (err) {
			pushToast("error", "memoryPage.errors.unknown", err instanceof Error ? err.message : String(err));
		} finally {
			busyRef.current = false;
			if (mountedRef.current) setBusyId(null);
		}
	};

	const visible = cwd ? proposals.filter((p) => !p.cwd || p.cwd === cwd) : proposals;
	return { visible, busyId, resolve };
}

function resolveProposalSource(
	proposal: PendingMemoryProposal,
	sessionName: string | undefined,
	t: ReturnType<typeof useT>,
): string | null {
	if (sessionName?.trim()) return t("memoryPage.v2.memory.proposalFromSession", { name: sessionName.trim() });
	const dirName = proposal.cwd
		.replace(/[\\/]+$/u, "")
		.split(/[\\/]/u)
		.at(-1);
	if (dirName) return t("memoryPage.v2.memory.proposalFromProject", { name: dirName });
	return null;
}

function ProposalItem({
	proposal,
	sessionName,
	busy,
	disabled,
	compact,
	onAccept,
	onReject,
}: {
	proposal: PendingMemoryProposal;
	sessionName?: string;
	busy: boolean;
	disabled: boolean;
	compact: boolean;
	onAccept: () => void;
	onReject: () => void;
}) {
	const t = useT();
	const shortId = proposal.traceId.slice(0, 8);
	const targets = formatTargets(proposal, t);
	const sourceLabel = resolveProposalSource(proposal, sessionName, t);
	const timeLabel = proposal.createdAt ? formatRunTime(proposal.createdAt) : null;
	const suggestedTitle = proposal.suggestedTitle?.trim();
	const suggestedContent = proposal.suggestedContent?.trim();
	const btnSize = compact ? "xs" : "sm";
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
				<div className="v2-mem-proposal-actions">
					<V2Button
						variant="ghost"
						size={btnSize}
						disabled={disabled}
						onClick={onReject}
						data-testid={`memory-proposal-reject-${shortId}`}
					>
						{t("memoryPage.proposal.reject")}
					</V2Button>
					<V2Button
						variant="primary"
						size={btnSize}
						disabled={disabled}
						onClick={onAccept}
						data-testid={`memory-proposal-accept-${shortId}`}
					>
						{busy ? t("memoryPage.proposal.accepting") : t("memoryPage.proposal.accept")}
					</V2Button>
				</div>
			}
		>
			{(suggestedTitle || suggestedContent) && (
				<div className="v2-mem-proposal-draft">
					{suggestedTitle && (
						<div className="v2-mem-proposal-title" data-testid={`memory-proposal-title-${shortId}`}>
							{suggestedTitle}
						</div>
					)}
					{suggestedContent && (
						<p className="v2-mem-proposal-preview" data-testid={`memory-proposal-preview-${shortId}`}>
							{suggestedContent}
						</p>
					)}
				</div>
			)}
			<div className="v2-mem-proposal-meta" title={proposal.traceId}>
				<span className="v2-mem-proposal-source">
					{sourceLabel ? `${sourceLabel} · ` : ""}
					{t("memoryPage.proposal.targets", { targets })}
				</span>
				<MetaTag className="v2-mem-proposal-trace" title={proposal.traceId}>
					{t("memoryPage.v2.memory.proposalTrace", { id: shortId })}
				</MetaTag>
			</div>
		</InlineBanner>
	);
}

/**
 * Jev 记忆沉淀待确认提案横幅（复用 InlineBanner / V2Button 8px / MetaTag）。
 * 采纳时按现有 memoryCreate 写盘并回填 accepted 金标；拒绝时仅回填 rejected，绝不写 Vault/MEMORY.md。
 */
export function MemoryProposalBanner({
	cwd,
	compact = false,
	onAccepted,
}: {
	cwd?: string | null;
	compact?: boolean;
	onAccepted?: () => void | Promise<void>;
}) {
	const { visible, busyId, resolve } = usePendingMemoryProposals(cwd, onAccepted);
	const sessions = useSessionsStore((s) => s.sessions);
	if (visible.length === 0) return null;
	const nameById = new Map(sessions.map((s) => [s.sessionId, s.name]));
	return (
		<div
			className="v2-mem-proposal-list"
			data-compact={compact ? "true" : undefined}
			data-testid="memory-proposal-list"
		>
			{visible.map((proposal) => (
				<ProposalItem
					key={proposal.traceId}
					proposal={proposal}
					sessionName={nameById.get(proposal.sessionId)}
					busy={busyId === proposal.traceId}
					disabled={busyId !== null}
					compact={compact}
					onAccept={() => void resolve(proposal, "accepted")}
					onReject={() => void resolve(proposal, "rejected")}
				/>
			))}
		</div>
	);
}
