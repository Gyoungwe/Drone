import type { PendingMemoryProposal } from "@drone/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { isDailyCwd } from "../../lib/daily";
import { pushToast } from "../../stores/toasts";

export const PROPOSALS_CHANGED_EVENT = "drone:memory-proposals-changed";

const notifyProposalsChanged = () =>
	typeof window !== "undefined" && window.dispatchEvent(new CustomEvent(PROPOSALS_CHANGED_EVENT));

export type TargetLayer = "project" | "global";

export interface ProposalOverrides {
	readonly title?: string;
	readonly content?: string;
}

interface PersistedReceipt {
	readonly layer: TargetLayer;
	readonly file: string;
}

export function formatTargets(proposal: PendingMemoryProposal, t: ReturnType<typeof useT>): string {
	return [
		proposal.worthMemory ? t("memoryPage.proposal.targetMemory") : "",
		proposal.worthVault ? t("memoryPage.proposal.targetVault") : "",
	]
		.filter(Boolean)
		.join(" / ");
}

export function resolveProjectCwd(
	proposal: PendingMemoryProposal,
	cwd: string | null | undefined,
): string | null {
	const candidate = proposal.cwd?.trim() || cwd?.trim() || null;
	if (!candidate || isDailyCwd(candidate)) return null;
	return candidate;
}

export function resolveProposalSource(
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

export function resolveProposalDraft(
	proposal: PendingMemoryProposal,
	t: ReturnType<typeof useT>,
	overrides?: ProposalOverrides,
): { title: string; body: string } {
	const shortId = proposal.traceId.slice(0, 8);
	const title =
		overrides?.title?.trim() ||
		proposal.suggestedTitle?.trim() ||
		t("memoryPage.proposal.noteTitle", { id: shortId });
	const body =
		overrides?.content?.trim() ||
		proposal.suggestedContent?.trim() ||
		t("memoryPage.proposal.noteBody", {
			session: proposal.sessionId || "-",
			targets: formatTargets(proposal, t),
		});
	return { title, body };
}

function buildDescription(title: string, body: string): string {
	const firstLine = body
		.split(/\r?\n/u)
		.map((line) =>
			line
				.replace(/^#{1,6}\s+/u, "")
				.replace(/^(?:[-*•]|\d+[.)])\s+/u, "")
				.trim(),
		)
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

export async function persistAcceptedProposal(
	proposal: PendingMemoryProposal,
	targetLayer: TargetLayer,
	projectCwd: string | null,
	t: ReturnType<typeof useT>,
	overrides?: ProposalOverrides,
): Promise<PersistedReceipt> {
	const pi = getPi();
	if (typeof pi.memoryCreate !== "function") {
		throw new Error(t("memoryPage.proposal.unavailableError"));
	}
	const targetCwd = targetLayer === "project" ? projectCwd : null;
	if (targetLayer === "project" && !targetCwd) {
		throw new Error(t("memoryPage.errors.project-layer-unavailable"));
	}
	const { title, body } = resolveProposalDraft(proposal, t, overrides);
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

async function recordProposalResolution(
	proposal: PendingMemoryProposal,
	action: "accepted" | "rejected",
	saved: PersistedReceipt | undefined,
	onAccepted?: () => void | Promise<void>,
): Promise<void> {
	const pi = getPi();
	if (typeof pi.resolveDecisionOutcome === "function") {
		await pi.resolveDecisionOutcome({
			question: "memory-write-gate.v1",
			traceId: proposal.traceId,
			userAction: action,
		});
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
}

export function usePendingMemoryProposals(cwd?: string | null, onAccepted?: () => void | Promise<void>) {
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
		overrides?: ProposalOverrides,
	): Promise<boolean> => {
		if (busyRef.current) return false;
		busyRef.current = true;
		setBusy({ traceId: proposal.traceId, target: targetLayer });
		try {
			let saved = persistedRef.current.get(proposal.traceId);
			if (action === "accepted" && !saved) {
				saved = await persistAcceptedProposal(
					proposal,
					targetLayer ?? "global",
					resolveProjectCwd(proposal, cwd),
					t,
					overrides,
				);
				persistedRef.current.set(proposal.traceId, saved);
			}
			await recordProposalResolution(proposal, action, saved, onAccepted);
			persistedRef.current.delete(proposal.traceId);
			if (mountedRef.current) {
				setProposals((prev) => prev.filter((item) => item.traceId !== proposal.traceId));
			}
			return true;
		} catch (err) {
			pushToast("error", "memoryPage.errors.unknown", err instanceof Error ? err.message : String(err));
			return false;
		} finally {
			busyRef.current = false;
			if (mountedRef.current) setBusy(null);
		}
	};

	const visible = cwd ? proposals.filter((p) => !p.cwd || p.cwd === cwd) : proposals;
	return { visible, busy, resolve };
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
