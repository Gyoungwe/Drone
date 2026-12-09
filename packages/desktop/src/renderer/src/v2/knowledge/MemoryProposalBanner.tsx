import type { PendingMemoryProposal } from "@drone/shared";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { formatRunTime } from "../../components/bots/bot-format";
import { useT } from "../../i18n";
import { isDailyCwd } from "../../lib/daily";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { InlineBanner, MetaTag, V2Button } from "../primitives";
import "./memory-proposal-banner.css";

const PROPOSALS_CHANGED_EVENT = "drone:memory-proposals-changed";
const notifyProposalsChanged = () =>
	typeof window !== "undefined" && window.dispatchEvent(new CustomEvent(PROPOSALS_CHANGED_EVENT));

type TargetLayer = "project" | "global";

interface PersistedReceipt {
	readonly layer: TargetLayer;
	readonly file: string;
}

function formatTargets(proposal: PendingMemoryProposal, t: ReturnType<typeof useT>): string {
	return [
		proposal.worthMemory ? t("memoryPage.proposal.targetMemory") : "",
		proposal.worthVault ? t("memoryPage.proposal.targetVault") : "",
	]
		.filter(Boolean)
		.join(" / ");
}

function resolveProjectCwd(proposal: PendingMemoryProposal, cwd: string | null | undefined): string | null {
	const candidate = proposal.cwd?.trim() || cwd?.trim() || null;
	if (!candidate || isDailyCwd(candidate)) return null;
	return candidate;
}

function buildDescription(title: string, body: string): string {
	const firstLine = body
		.split(/\r?\n/u)
		.map((line) => line.replace(/^(?:[-*•]|\d+[.)])\s+/u, "").trim())
		.find(Boolean);
	const raw = (firstLine || title).replaceAll(/\s+/g, " ").trim();
	return raw.length > 140 ? `${raw.slice(0, 139).trimEnd()}…` : raw;
}

async function verifyPersistedReadback(
	targetLayer: TargetLayer,
	targetCwd: string | null,
	file: string,
	t: ReturnType<typeof useT>,
): Promise<void> {
	const pi = getPi();
	if (typeof pi.memoryEntries !== "function") return;
	const entries = await pi.memoryEntries(targetCwd);
	const found =
		targetLayer === "project"
			? entries.projectAvailable === true &&
				Boolean(entries.project?.some((entry) => entry.ref.kind === "file" && entry.ref.file === file))
			: entries.global.some((entry) => entry.ref.kind === "file" && entry.ref.file === file);
	if (!found) throw new Error(t("memoryPage.proposal.readbackFailed", { file }));
}

async function persistAcceptedProposal(
	proposal: PendingMemoryProposal,
	targetLayer: TargetLayer,
	projectCwd: string | null,
	t: ReturnType<typeof useT>,
): Promise<PersistedReceipt> {
	const pi = getPi();
	if (typeof pi.memoryCreate !== "function") {
		throw new Error(t("memoryPage.proposal.unavailableError"));
	}
	const targetCwd = targetLayer === "project" ? projectCwd : null;
	if (targetLayer === "project" && !targetCwd) {
		throw new Error(t("memoryPage.errors.project-layer-unavailable"));
	}
	const shortId = proposal.traceId.slice(0, 8);
	const title = proposal.suggestedTitle?.trim() || t("memoryPage.proposal.noteTitle", { id: shortId });
	const body =
		proposal.suggestedContent?.trim() ||
		t("memoryPage.proposal.noteBody", {
			session: proposal.sessionId || "-",
			targets: formatTargets(proposal, t),
		});
	const created = await pi.memoryCreate(targetCwd, {
		layer: targetLayer,
		kind: "file",
		type: targetLayer === "project" ? "project" : "user",
		title,
		description: buildDescription(title, body),
		body,
		claim: "judgment",
		...(proposal.sessionId ? { sources: [{ kind: "note", ref: `session:${proposal.sessionId}` }] } : {}),
	});
	if (created.ref.kind !== "file" || created.ref.layer !== targetLayer || !created.ref.file.trim()) {
		throw new Error(t("memoryPage.proposal.readbackFailed", { file: "-" }));
	}
	await verifyPersistedReadback(targetLayer, targetCwd, created.ref.file, t);
	return { layer: targetLayer, file: created.ref.file };
}

function usePendingMemoryProposals(cwd?: string | null, onAccepted?: () => void | Promise<void>) {
	const t = useT();
	const [proposals, setProposals] = useState<readonly PendingMemoryProposal[]>([]);
	const [busy, setBusy] = useState<{ traceId: string; target?: TargetLayer } | null>(null);
	const busyRef = useRef(false);
	const persistedRef = useRef(new Map<string, PersistedReceipt>());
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

	const resolve = async (
		proposal: PendingMemoryProposal,
		action: "accepted" | "rejected",
		targetLayer?: TargetLayer,
	) => {
		if (busyRef.current) return;
		busyRef.current = true;
		setBusy({ traceId: proposal.traceId, target: targetLayer });
		try {
			const pi = getPi();
			let saved = persistedRef.current.get(proposal.traceId);
			if (action === "accepted" && !saved) {
				const layer = targetLayer ?? "global";
				saved = await persistAcceptedProposal(proposal, layer, resolveProjectCwd(proposal, cwd), t);
				persistedRef.current.set(proposal.traceId, saved);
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
			notifyProposalsChanged();
			if (action === "accepted" && saved) {
				pushToast(
					"info",
					saved.layer === "project"
						? "memoryPage.proposal.acceptedProjectToast"
						: "memoryPage.proposal.acceptedGlobalToast",
					saved.file,
				);
				await onAccepted?.();
			} else {
				pushToast("info", "memoryPage.proposal.rejectedToast");
			}
		} catch (err) {
			pushToast("error", "memoryPage.errors.unknown", err instanceof Error ? err.message : String(err));
		} finally {
			busyRef.current = false;
			if (mountedRef.current) setBusy(null);
		}
	};

	const visible = cwd ? proposals.filter((p) => !p.cwd || p.cwd === cwd) : proposals;
	return { visible, busy, resolve };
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

function ProposalActions({
	shortId,
	hasProject,
	busyTarget,
	disabled,
	compact,
	onAccept,
	onReject,
}: {
	shortId: string;
	hasProject: boolean;
	busyTarget?: TargetLayer;
	disabled: boolean;
	compact: boolean;
	onAccept: (layer: TargetLayer) => void;
	onReject: () => void;
}) {
	const t = useT();
	const btnSize = compact ? "xs" : "sm";
	return (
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
				variant={hasProject ? "secondary" : "primary"}
				size={btnSize}
				disabled={disabled}
				onClick={() => onAccept("global")}
				data-testid={`memory-proposal-accept-global-${shortId}`}
			>
				{busyTarget === "global" ? t("memoryPage.proposal.accepting") : t("memoryPage.proposal.acceptGlobal")}
			</V2Button>
			{hasProject && (
				<V2Button
					variant="primary"
					size={btnSize}
					disabled={disabled}
					onClick={() => onAccept("project")}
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
	onAccept,
	onReject,
}: {
	proposal: PendingMemoryProposal;
	projectCwd: string | null;
	sessionName?: string;
	busyTarget?: TargetLayer;
	disabled: boolean;
	compact: boolean;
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
					onAccept={onAccept}
					onReject={onReject}
				/>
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

/** 轻量读取待确认提案数量（供右栏收起态角标快捷展开使用）。 */
export function usePendingProposalCount(cwd?: string | null): number {
	const [count, setCount] = useState(0);
	useEffect(() => {
		let live = true;
		const pi = getPi();
		if (typeof pi.listPendingMemoryProposals !== "function") return undefined;
		const refresh = () => {
			void pi
				.listPendingMemoryProposals()
				.then(
					(items) => live && setCount((cwd ? items.filter((p) => !p.cwd || p.cwd === cwd) : items).length),
				)
				.catch(() => live && setCount(0));
		};
		refresh();
		window.addEventListener(PROPOSALS_CHANGED_EVENT, refresh);
		return () => {
			live = false;
			window.removeEventListener(PROPOSALS_CHANGED_EVENT, refresh);
		};
	}, [cwd]);
	return count;
}

/**
 * Jev 记忆沉淀待确认提案横幅（复用 InlineBanner / V2Button 8px / MetaTag）。
 * 直达「采纳到项目 / 采纳到全局」写入正式文件记忆（kind: "file"）并强制写后回读核验，通过后才回填 accepted 金标。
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
	const { visible, busy, resolve } = usePendingMemoryProposals(cwd, onAccepted);
	const sessions = useSessionsStore((s) => s.sessions);
	useLayoutEffect(() => {
		onCountChange?.(visible.length);
	}, [visible.length, onCountChange]);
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
					projectCwd={resolveProjectCwd(proposal, cwd)}
					sessionName={nameById.get(proposal.sessionId)}
					busyTarget={busy?.traceId === proposal.traceId ? busy.target : undefined}
					disabled={busy !== null}
					compact={compact}
					onAccept={(layer) => void resolve(proposal, "accepted", layer)}
					onReject={() => void resolve(proposal, "rejected")}
				/>
			))}
		</div>
	);
}
