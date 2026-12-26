import { loadPiBotsStoreSync, type PiBotsStoreBridge } from "../extensions/pi-bots-bridge";
import type { PiBotsHandoffRecord, PiBotsRunRecord, PiBotsStoreLibrary } from "../extensions/pi-bots-store";
import { areSameProjectPathsSync } from "../project/project-path";
import { RECEIPT_TYPE } from "../session/custom-entries";
import type { RegisteredSession } from "../session/registry";
import type { SubagentHandoffSnapshot } from "./client-types";
import { asRec, asStr, isMarkedIsolated } from "./handlers/research-plans-board-project";
import {
	hasPlanStoreFiles,
	isRunIsolatedInPlan,
	loadPlanIsolationIndex,
	type PlanIsolationScope,
	resolveMemberDisplayName,
} from "./receipt-isolation";
import { projectReceiptRow } from "./receipt-projection";

export { isRunIsolatedInPlan, loadPlanIsolationIndex, resolveMemberDisplayName } from "./receipt-isolation";

const ANCHOR_TYPE = "drone:subbot-dispatch/v1";
const MAX_MESSAGES_FILE_BYTES = 8 * 1024 * 1024;

export type ReceiptScope = PlanIsolationScope;

export function parseEpochMs(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
	if (typeof raw !== "string" || !raw.trim()) return undefined;
	const parsed = Date.parse(raw);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function findMatchingEnvelope(
	agentDir: string,
	run: { runId: string; from?: string; to: string },
	handoff: { id: string; createdAt?: string; outcome?: string; verdict?: string },
	extensionRoots?: readonly string[],
) {
	const store = loadPiBotsStoreSync(extensionRoots);
	if (!store) return undefined;
	const ledger = store.readMessagesLedger(agentDir, {
		maxBytes: MAX_MESSAGES_FILE_BYTES,
		kind: "done",
		from: run.to,
		...(run.from ? { to: run.from } : {}),
	});
	if (!ledger.ok) return undefined;
	const matches = ledger.messages
		.map(asRec)
		.filter(
			(m) =>
				m?.version === 2 &&
				m.kind === "done" &&
				m.from === run.to &&
				(!run.from || m.to === run.from) &&
				m.createdAt === handoff.createdAt &&
				m.outcome === handoff.outcome &&
				m.verdict === handoff.verdict &&
				(!m.runId || m.runId === run.runId) &&
				(!m.handoffId || m.handoffId === handoff.id) &&
				!isMarkedIsolated(m),
		);
	return matches.length === 1 ? matches[0] : undefined;
}

function resolveRosterDisplayName(
	store: Pick<PiBotsStoreLibrary, "readBotRoster"> | undefined,
	run: Pick<PiBotsRunRecord, "cwd" | "to">,
	agentDir: string,
): string | undefined {
	if (!store) return undefined;
	try {
		const roster = store.readBotRoster({ cwd: run.cwd, projectTrusted: false, agentDir });
		return roster.find((bot) => bot.id === run.to)?.name?.trim() || undefined;
	} catch {
		return undefined;
	}
}

export function buildReceiptPayload(params: {
	run: Pick<
		PiBotsRunRecord,
		| "cwd"
		| "parentSessionId"
		| "runId"
		| "sessionId"
		| "handoffId"
		| "dispatchId"
		| "from"
		| "to"
		| "revision"
		| "state"
		| "outcome"
		| "finishedAt"
		| "lastActivityAt"
	>;
	handoff?: PiBotsHandoffRecord;
	verification: string;
	agentDir: string;
	displayName?: string;
	parentMessageId?: string;
	fallbackNow?: number;
	extensionRoots?: readonly string[];
}) {
	const { run, handoff, verification, agentDir, displayName, parentMessageId, fallbackNow, extensionRoots } =
		params;
	const isUnreported =
		!handoff || handoff.reportSource === "system" || run.outcome === "stopped_without_report";
	const message =
		handoff && !isUnreported ? findMatchingEnvelope(agentDir, run, handoff, extensionRoots) : undefined;
	const createdAt =
		parseEpochMs(handoff?.createdAt) ??
		parseEpochMs(message?.createdAt) ??
		parseEpochMs(run.finishedAt) ??
		parseEpochMs(run.lastActivityAt) ??
		fallbackNow;
	const outcome =
		run.state === "cancelled"
			? "cancelled"
			: run.outcome === "stopped_without_report"
				? "failed"
				: (run.outcome ?? handoff?.outcome);
	return {
		v: 1,
		cwd: run.cwd,
		parentSessionId: run.parentSessionId,
		runId: run.runId,
		childSessionId: run.sessionId,
		handoffId: run.handoffId,
		dispatchId: run.dispatchId,
		parentMessageId,
		botId: run.to,
		botDisplayName: displayName,
		revision: run.revision,
		createdAt,
		outcome,
		verdict: handoff?.verdict,
		scientificVerdict: handoff?.scientificVerdict,
		subject: message?.subject,
		summary: handoff?.summary,
		body: message?.body,
		artifacts: handoff?.artifacts,
		verification,
		isUnreported,
	};
}

async function resolvePlanAccess(
	run: PiBotsRunRecord,
	planId: string | undefined,
	agentDir: string,
	initialDisplay?: string,
	extensionRoots?: readonly string[],
	store?: Partial<PiBotsStoreBridge>,
): Promise<{ allowed: boolean; displayName?: string }> {
	if (!planId && !hasPlanStoreFiles(agentDir, extensionRoots, store))
		return { allowed: true, displayName: initialDisplay };
	const idx = await loadPlanIsolationIndex(agentDir, run.cwd, extensionRoots, store);
	if (!idx.ok) return { allowed: false };
	if (planId) {
		const plan = idx.plans.find((p) => p.planId === planId);
		if (
			!plan ||
			isRunIsolatedInPlan(plan, run, {
				isolatedSessionIds: idx.isolatedSessionIds,
				isolatedAssigneeKeysByPlan: idx.isolatedAssigneeKeysByPlan,
				strictUnassigned: true,
			})
		)
			return { allowed: false };
		return { allowed: true, displayName: resolveMemberDisplayName(plan, run) ?? initialDisplay };
	}
	if (idx.isolatedSessionIds.has(run.sessionId)) return { allowed: false };
	let displayName = initialDisplay;
	for (const plan of idx.plans) {
		if (
			isRunIsolatedInPlan(plan, run, {
				isolatedSessionIds: idx.isolatedSessionIds,
				isolatedAssigneeKeysByPlan: idx.isolatedAssigneeKeysByPlan,
				strictUnassigned: false,
			})
		)
			return { allowed: false };
		displayName = displayName ?? resolveMemberDisplayName(plan, run);
	}
	return { allowed: true, displayName };
}

export async function resolveReceiptContext(
	parent: RegisteredSession | undefined,
	run: PiBotsRunRecord,
	agentDir: string,
	store?: Pick<PiBotsStoreLibrary, "readBotRoster"> & Partial<PiBotsStoreBridge>,
	extensionRoots?: readonly string[],
) {
	const raw = asRec(run);
	if (isMarkedIsolated(raw)) return null;
	if (
		parent &&
		(parent.readOnly ||
			!areSameProjectPathsSync(parent.cwd, run.cwd) ||
			parent.session.sessionId !== run.parentSessionId)
	) {
		return null;
	}
	const access = await resolvePlanAccess(
		run,
		asStr(raw?.planId),
		agentDir,
		asStr(raw?.roleName) ?? asStr(raw?.displayName),
		extensionRoots,
		store,
	);
	if (!access.allowed) return null;
	if (!parent) return {};
	const manager = parent.session.sessionManager;
	const matches = (entry: ReturnType<typeof manager.getBranch>[number]) =>
		entry.type === "custom" &&
		entry.customType === ANCHOR_TYPE &&
		asRec(entry.data)?.runId === run.runId &&
		asRec(entry.data)?.childSessionId === run.sessionId;
	const branch = manager.getBranch();
	let anchor = branch.find(matches);
	if (!anchor) {
		if (manager.getEntries().some(matches)) return null;
		const message =
			branch.findLast((e) => e.type === "message" && e.message.role === "assistant") ??
			branch.findLast((e) => e.type === "message" && e.message.role === "user");
		const id = manager.appendCustomEntry(ANCHOR_TYPE, {
			runId: run.runId,
			childSessionId: run.sessionId,
			...(message ? { parentMessageId: message.id } : {}),
		});
		anchor = manager.getBranch().find((e) => e.id === id && matches(e));
	}
	if (anchor?.type !== "custom") return null;
	const displayName = access.displayName ?? resolveRosterDisplayName(store, run, agentDir);
	return {
		manager,
		anchorId: anchor.id,
		displayName,
		parentMessageId: asStr(asRec(anchor.data)?.parentMessageId),
	};
}

export function persistReceipt(
	context: NonNullable<Awaited<ReturnType<typeof resolveReceiptContext>>>,
	run: PiBotsRunRecord,
	handoff: PiBotsHandoffRecord | undefined,
	verification: string,
	agentDir: string,
	extensionRoots?: readonly string[],
): SubagentHandoffSnapshot | undefined {
	const { manager, anchorId, parentMessageId, displayName } = context;
	if (!manager || !run.parentSessionId) return undefined;
	if (isMarkedIsolated(asRec(handoff))) return undefined;
	const branch = manager.getBranch();
	if (!branch.some((e) => e.id === anchorId)) return undefined;
	if (run.state !== "finished" && run.state !== "cancelled" && run.outcome !== "blocked") return undefined;
	if (run.handoffId && !handoff) return undefined;
	const row = projectReceiptRow(
		buildReceiptPayload({
			run,
			handoff,
			verification,
			agentDir,
			displayName,
			parentMessageId,
			fallbackNow: Date.now(),
			extensionRoots,
		}),
		run.parentSessionId,
		run.cwd,
	);
	const receipt = row?.subagentHandoff?.receipt;
	if (!receipt) return undefined;
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== RECEIPT_TYPE) continue;
		const existing = projectReceiptRow(entry.data, run.parentSessionId, run.cwd)?.subagentHandoff;
		if (
			existing?.receipt?.receiptKey === receipt.receiptKey &&
			existing.receipt.revision >= receipt.revision
		) {
			return existing;
		}
	}
	const id = manager.appendCustomEntry(RECEIPT_TYPE, { ...receipt, v: 1, cwd: run.cwd });
	const saved = manager.getBranch().find((e) => e.id === id);
	if (saved?.type === "custom" && saved.customType === RECEIPT_TYPE) {
		return projectReceiptRow(saved.data, run.parentSessionId, run.cwd)?.subagentHandoff;
	}
	return undefined;
}
