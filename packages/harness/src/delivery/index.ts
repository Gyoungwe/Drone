import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type HarnessTaskView, taskViewFromBranch } from "../prompt/branch.ts";
import { HARNESS_UNIT_ENTRY } from "../prompt/contract.ts";

export const DELIVERY_CUSTOM_TYPE = "drone-harness-delivery-v1" as const;
export const KNOWLEDGE_REVIEW_CHANNEL = "drone:knowledge-review/v1" as const;

export interface HarnessBudgetStatus {
	used: number;
	limit: number;
	percent: number;
	level: "normal" | "warning" | "critical" | "exhausted";
}

export interface HarnessDeliveryStatus {
	taskId?: string;
	complete: boolean;
	missing: string[];
	unsettled: string[];
	budget: HarnessBudgetStatus;
}

export interface KnowledgeReviewEvent {
	v: 1;
	sessionId: string;
	snapshot: {
		enabled: true;
		body: string;
		milestoneId?: string;
		deliverables: Array<{ id: string; path?: string }>;
	};
}

export function budgetStatus(used: number, limit: number): HarnessBudgetStatus {
	const safeUsed = Number.isFinite(used) && used >= 0 ? used : 0;
	const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : 0;
	const percent = safeLimit ? Math.min(100, Math.round((safeUsed / safeLimit) * 100)) : 0;
	const level: HarnessBudgetStatus["level"] =
		safeLimit > 0 && safeUsed >= safeLimit
			? "exhausted"
			: percent >= 85
				? "critical"
				: percent >= 50
					? "warning"
					: "normal";
	return { used: safeUsed, limit: safeLimit, percent, level };
}

/** Reuse host acceptance and operation states. This is not a new verifier. */
export function assessTaskDelivery(view: HarnessTaskView): HarnessDeliveryStatus {
	const task = view.tasks.find((item) => item.id === view.activeTaskId);
	if (!task) return { complete: false, missing: [], unsettled: [], budget: budgetStatus(0, 0) };
	const missing = task.milestones
		.filter((m) => m.state !== "completed")
		.map((m) => `${m.id}: ${m.title}${m.acceptance.path ? ` (${m.acceptance.path})` : ""}`)
		.slice(0, 8);
	const unsettled = [
		...task.operations
			.filter((o) => o.state === "started" || o.state === "unknown")
			.map((o) => `operation ${o.id}: ${o.state}`),
		...task.actions.filter((a) => a.state === "pending").map((a) => `user action ${a.id}: ${a.title}`),
	].slice(0, 8);
	return {
		taskId: task.id,
		complete: task.milestones.length > 0 && missing.length === 0 && unsettled.length === 0,
		missing,
		unsettled,
		budget: budgetStatus(task.budget.calls, view.limits.totalCalls),
	};
}

export function renderDeliveryStatus(status: HarnessDeliveryStatus): string {
	return `Host delivery check: ${status.complete ? "recorded acceptance satisfied" : "incomplete"}; missing: ${status.missing.join("; ") || "none recorded"}; unsettled: ${status.unsettled.join("; ") || "none"}; budget ${status.budget.used}/${status.budget.limit} (${status.budget.level}). Do not claim missing or unchecked deliverables are complete. Acceptance is operational, not scientific certification.`;
}

/**
 * Observe delivery at `agent_before_settle`.
 * Persists delivery status via `pi.appendEntry` and announces completed milestones
 * on `pi.events` (`drone:knowledge-review/v1`) — gracefully a no-op in plain Pi.
 */
export function registerDeliveryExtension(pi: ExtensionAPI): void {
	let last = "";
	let activeSessionId = "";
	let shutDown = false;

	const sessionId = (ctx: ExtensionContext): string | undefined => {
		try {
			const id = ctx.sessionManager.getSessionId();
			if (!activeSessionId && !shutDown) activeSessionId = id;
			return id === activeSessionId ? id : undefined;
		} catch {
			return undefined;
		}
	};

	const restore = (_event: unknown, ctx: ExtensionContext) => {
		try {
			shutDown = false;
			activeSessionId = ctx.sessionManager.getSessionId();
		} catch {
			return;
		}
		last = "";
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === DELIVERY_CUSTOM_TYPE) {
				const data = entry.data as { fingerprint?: unknown } | undefined;
				if (typeof data?.fingerprint === "string") last = data.fingerprint;
			}
		}
	};

	pi.on("session_start", restore);
	pi.on("session_tree", restore);
	pi.on("session_shutdown", () => {
		shutDown = true;
		activeSessionId = "";
		last = "";
	});

	pi.on("agent_before_settle", (_event, ctx) => {
		const id = sessionId(ctx);
		if (!id) return;
		try {
			const view = taskViewFromBranch(ctx.sessionManager.getBranch());
			if (!view) return;
			const status = assessTaskDelivery(view);
			const fingerprint = JSON.stringify(status);
			if (fingerprint === last) return;
			last = fingerprint;
			const message = renderDeliveryStatus(status);
			pi.appendEntry(DELIVERY_CUSTOM_TYPE, { fingerprint, status, message });
			if (!status.complete) {
				pi.appendEntry(HARNESS_UNIT_ENTRY, { unit: "delivery", action: "gap" });
			}
			const completedMilestones =
				view.tasks
					.find((task) => task.id === view.activeTaskId)
					?.milestones.filter((milestone) => milestone.state === "completed") ?? [];
			if (completedMilestones.length) {
				const payload: KnowledgeReviewEvent = {
					v: 1,
					sessionId: id,
					snapshot: {
						enabled: true,
						body: "",
						milestoneId: status.taskId,
						deliverables: completedMilestones
							.filter((milestone) => typeof milestone.acceptance.path === "string")
							.map((milestone) => ({ id: milestone.id, path: milestone.acceptance.path ?? undefined })),
					},
				};
				pi.events.emit(KNOWLEDGE_REVIEW_CHANNEL, payload);
			}
		} catch {
			// best effort
		}
	});
}
