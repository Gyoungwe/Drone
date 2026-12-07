import type { BotDetail, BotProposalDetails } from "@drone/shared";
import { useRef, useState } from "react";
import { getPi } from "../../api";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { startBotSession } from "../bot-session";
import { askConfirm } from "../confirm-store";
import { InlineBanner, StatusChip, V2Button } from "../primitives";

function ProposalMetaGrid({ draft }: { draft: BotProposalDetails["draft"] }) {
	const t = useT();
	const callsLabel = draft.calls === "*" ? t("bots.v2.proposal.callsAll") : draft.calls.join(", ") || "—";
	return (
		<dl className="v2-proposal-grid">
			<div>
				<dt>{t("bots.v2.proposal.tools")}</dt>
				<dd className="v2-proposal-mono">{draft.tools.length ? draft.tools.join(", ") : "—"}</dd>
			</div>
			<div>
				<dt>{t("bots.v2.proposal.skills")}</dt>
				<dd className="v2-proposal-mono">{draft.skills.length ? draft.skills.join(", ") : "—"}</dd>
			</div>
			<div>
				<dt>{t("bots.v2.proposal.permission")}</dt>
				<dd>{draft.permission === "full" ? t("bots.v2.permFull") : t("bots.v2.permAsk")}</dd>
			</div>
			<div>
				<dt>{t("bots.v2.proposal.calls")}</dt>
				<dd className="v2-proposal-mono">{callsLabel}</dd>
			</div>
		</dl>
	);
}

function ProposalActions({
	created,
	creating,
	rejected,
	hasConflict,
	cwd,
	onCreate,
	onReject,
	onOpenSettings,
}: {
	created: BotDetail | null;
	creating: boolean;
	rejected: boolean;
	hasConflict: boolean;
	cwd: string | null;
	onCreate: () => void;
	onReject: () => void;
	onOpenSettings: () => void;
}) {
	const t = useT();
	return (
		<footer className="v2-proposal-actions">
			{created ? (
				<>
					<StatusChip tone="ok">
						<span data-testid="bot-proposal-created">{t("bots.v2.proposal.created")}</span>
					</StatusChip>
					<V2Button size="sm" onClick={onOpenSettings}>
						{t("bots.v2.proposal.openSettings")}
					</V2Button>
					<V2Button variant="primary" size="sm" onClick={() => void startBotSession(created.id, cwd)}>
						{t("bots.v2.proposal.startChat")}
					</V2Button>
				</>
			) : rejected ? (
				<StatusChip tone="idle">
					<span data-testid="bot-proposal-rejected">{t("bots.v2.proposal.rejected")}</span>
				</StatusChip>
			) : (
				<>
					<V2Button
						variant="ghost"
						size="sm"
						disabled={creating}
						onClick={onReject}
						data-testid="bot-proposal-reject"
					>
						{t("bots.v2.proposal.reject")}
					</V2Button>
					<V2Button
						variant="primary"
						size="sm"
						disabled={creating}
						onClick={onCreate}
						data-testid="bot-proposal-create"
					>
						{creating
							? t("bots.v2.proposal.creating")
							: hasConflict
								? t("bots.v2.proposal.createOverwrite")
								: t("bots.v2.proposal.create")}
					</V2Button>
				</>
			)}
		</footer>
	);
}

function reportBotProposalOutcome(traceId: string | undefined, userAction: "accepted" | "rejected") {
	const trimmed = traceId?.trim();
	if (!trimmed) return;
	const pi = getPi();
	if (typeof pi.resolveDecisionOutcome !== "function") return;
	void pi
		.resolveDecisionOutcome({ question: "bot-dispatch.v1", traceId: trimmed, userAction })
		.catch(() => undefined);
}

function useBotProposalActions(details: BotProposalDetails, cwd: string | null) {
	const t = useT();
	const { draft, conflicts } = details;
	const [creating, setCreating] = useState(false);
	const creatingRef = useRef(false);
	const settledRef = useRef(false);
	const [created, setCreated] = useState<BotDetail | null>(null);
	const [rejected, setRejected] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const hasConflict = conflicts.length > 0;

	const handleCreate = async () => {
		if (creatingRef.current || settledRef.current) return;
		creatingRef.current = true;
		setCreating(true);
		setError(null);
		try {
			let overwrite = false;
			if (hasConflict) {
				const ok = await askConfirm({
					title: t("bots.v2.proposal.overwriteTitle", { name: draft.name }),
					body: t("bots.v2.proposal.overwriteBody", { conflicts: conflicts.join("、") }),
					confirmLabel: t("bots.v2.proposal.overwriteConfirm"),
					danger: true,
				});
				if (!ok) return;
				overwrite = true;
			}
			const saved = await getPi().createBotFromProposal({ draft, overwrite });
			settledRef.current = true;
			setCreated(saved);
			reportBotProposalOutcome(details.traceId, "accepted");
			await useBotsStore.getState().load(cwd);
			pushToast("info", "bots.v2.proposal.createdToast", saved.name);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			setError(msg);
			pushToast("error", "bots.v2.failed", msg);
		} finally {
			creatingRef.current = false;
			setCreating(false);
		}
	};

	const handleReject = () => {
		if (creatingRef.current || settledRef.current) return;
		settledRef.current = true;
		setRejected(true);
		reportBotProposalOutcome(details.traceId, "rejected");
	};

	return { creating, created, rejected, error, hasConflict, handleCreate, handleReject };
}

/**
 * B4b：对话内 Bot 提议卡片（`BOT_PROPOSAL_CUSTOM_TYPE = "pi-bots:proposal"`）。
 * 展示草稿元数据、冲突提示与可折叠 prompt markdown 预览；用户点击「创建 Bot」才写盘。
 */
export function BotProposalCard({ details }: { details: BotProposalDetails }) {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd);
	const { draft, conflicts, markdown } = details;
	const [showPreview, setShowPreview] = useState(false);
	const { creating, created, rejected, error, hasConflict, handleCreate, handleReject } =
		useBotProposalActions(details, cwd);

	const openSettings = () => {
		useBotsStore.getState().select(created?.id ?? draft.id);
		useUiStore.getState().setView("bots");
	};

	return (
		<section className="v2-proposal-card" data-testid="bot-proposal-card" data-bot-id={draft.id}>
			<header className="v2-proposal-head">
				<BotAvatar kind={resolveBotAvatar(draft.avatar, draft.name)} size={40} source="user" />
				<div className="min-w-0 flex-1">
					<div className="v2-proposal-title">
						<span>{draft.name}</span>
						<span className="v2-proposal-id">{draft.id}</span>
						<StatusChip tone="idle">{t("bots.v2.proposal.badge")}</StatusChip>
					</div>
					{draft.description && <p className="v2-proposal-desc">{draft.description}</p>}
				</div>
			</header>
			<ProposalMetaGrid draft={draft} />
			{hasConflict && !created && (
				<InlineBanner tone="warn" testId="bot-proposal-conflict">
					{t("bots.v2.proposal.conflictWarn", { conflicts: conflicts.join(" · ") })}
				</InlineBanner>
			)}
			<div className="v2-proposal-preview-wrap">
				<button
					type="button"
					className="v2-proposal-toggle"
					aria-expanded={showPreview}
					onClick={() => setShowPreview((v) => !v)}
				>
					{showPreview ? t("bots.v2.proposal.hidePreview") : t("bots.v2.proposal.showPreview")}
				</button>
				{showPreview && (
					<pre className="v2-proposal-preview" data-testid="bot-proposal-preview">
						{markdown || draft.body}
					</pre>
				)}
			</div>
			{error && (
				<p className="v2-proposal-error" role="alert">
					{error}
				</p>
			)}
			<ProposalActions
				created={created}
				creating={creating}
				rejected={rejected}
				hasConflict={hasConflict}
				cwd={cwd}
				onCreate={() => void handleCreate()}
				onReject={handleReject}
				onOpenSettings={openSettings}
			/>
		</section>
	);
}
