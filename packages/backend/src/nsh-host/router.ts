import { basename } from "node:path";
import type {
	ResearchPlanProjectGroup,
	ResearchPlanSummaryItem,
	ResearchPlansListGroupedInput,
	ResearchPlansListGroupedResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { CalendarStore, CalendarStoreError } from "../dispatch/calendar-store";
import { createArtifactCommentHandlers } from "./handlers/artifact-comments";
import { createHarnessConfigHandlers } from "./handlers/harness-config";
import { createKnowledgeHandlers } from "./handlers/knowledge";
import { createLiteratureHandlers } from "./handlers/literature";
import { createMemoryHandlers } from "./handlers/memory";
import { createOpsHandlers } from "./handlers/ops";
import {
	buildPlanFilter,
	canonCached,
	createResearchPlanHandlers,
	extractRecordList,
	foldPlanPath,
	groupByPlanId,
	matchesPlanRow,
	openPlansSqlite,
	readPlanMeta,
	readPlansLedgerJson,
	resolveSafeStoreFile,
} from "./handlers/research-plans";
import { asRec, asStr, type Rec } from "./handlers/research-plans-board-project";
import { mapPlanStatus } from "./handlers/research-plans-project";
import { createRsiAuditHandlers } from "./handlers/rsi-audit";
import { createTelemetryHandlers } from "./handlers/session-telemetry";
import { createSessionHandlers } from "./handlers/sessions";
import { createSettingsHandlers } from "./handlers/settings";
import { createSkillRepoRemover } from "./handlers/skills-remove";
import { createUpdateHandlers } from "./handlers/updates";
import { createWorkspaceHandlers } from "./handlers/workspace";
import { type NshHostContext, NshHostError, type RpcHandler } from "./types";

export interface NshRouter {
	invoke(method: string, args: unknown[]): Promise<unknown>;
	listMethods(): string[];
}

function emitSchedule(ctx: NshHostContext, reason: "calendar" | "routine", itemId?: string): void {
	ctx.emitEvent({
		type: "schedule_updated",
		reason,
		...(itemId ? { itemId } : {}),
		updatedAt: Date.now(),
	});
}

function createCalendarOps(ctx: NshHostContext): Record<string, RpcHandler> {
	const store = new CalendarStore(ctx.agentDir);
	const run = async <T>(fn: () => Promise<T>): Promise<T> => {
		try {
			return await fn();
		} catch (e) {
			if (e instanceof CalendarStoreError) throw new NshHostError(e.code, e.message);
			throw e;
		}
	};
	return {
		"ops.listCalendarItems": (f) => run(() => store.list(f as Parameters<CalendarStore["list"]>[0])),
		"ops.createCalendarItem": (input) =>
			run(async () => {
				const item = await store.create(input, "user");
				emitSchedule(ctx, "calendar", item.id);
				return item;
			}),
		"ops.updateCalendarItem": (id, patch) =>
			run(async () => {
				const item = await store.update(id, patch);
				emitSchedule(ctx, "calendar", item.id);
				return item;
			}),
		"ops.deleteCalendarItem": (id) =>
			run(async () => {
				const res = await store.delete(id);
				if (res.deleted) emitSchedule(ctx, "calendar", res.id);
				return res;
			}),
	};
}

function toPlanSummary(
	row: Rec,
	ticketCount: number,
	memberCount: number,
	storageBackend: "sqlite" | "jsonl",
): ResearchPlanSummaryItem | null {
	const planId = asStr(row.planId ?? row.plan_id);
	if (!planId) return null;
	const projectDir = asStr(row.projectDir ?? row.project_dir);
	const { projectName, sessionId } = readPlanMeta(row, projectDir);
	return {
		planId,
		title: asStr(row.title) ?? planId,
		...(projectDir ? { projectDir } : {}),
		...(projectName ? { projectName } : {}),
		...(sessionId ? { sessionId } : {}),
		status: mapPlanStatus(row.status),
		storageBackend,
		ticketCount,
		memberCount,
		createdAt: asStr(row.createdAt ?? row.created_at) ?? new Date(0).toISOString(),
		updatedAt: asStr(row.updatedAt ?? row.updated_at) ?? new Date(0).toISOString(),
	};
}

function groupPlanSummaries(items: readonly ResearchPlanSummaryItem[]): ResearchPlanProjectGroup[] {
	const cache = new Map<string, string | null>();
	const buckets = new Map<
		string,
		{ projectDir: string; projectName: string; plans: ResearchPlanSummaryItem[] }
	>();
	for (const item of items) {
		const key = item.projectDir ? (canonCached(item.projectDir, cache) ?? foldPlanPath(item.projectDir)) : "";
		const b = buckets.get(key) ?? {
			projectDir: item.projectDir ?? "",
			projectName: item.projectName ?? (item.projectDir ? basename(item.projectDir) : "Unassigned"),
			plans: [],
		};
		b.plans.push(item);
		buckets.set(key, b);
	}
	return [...buckets.values()]
		.map((b) => {
			b.plans.sort((a, c) => c.updatedAt.localeCompare(a.updatedAt) || a.planId.localeCompare(c.planId));
			const head = b.plans[0];
			return {
				projectDir: head?.projectDir ?? b.projectDir,
				projectName: head?.projectName ?? b.projectName,
				updatedAt: head?.updatedAt ?? new Date(0).toISOString(),
				planCount: b.plans.length,
				plans: b.plans,
			};
		})
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.projectDir.localeCompare(b.projectDir));
}

async function listGroupedPlans(
	agentDir: string,
	rawInput?: unknown,
): Promise<ResearchPlansListGroupedResult> {
	const input = asRec(rawInput) as ResearchPlansListGroupedInput | null;
	const filter = buildPlanFilter(input ?? undefined);
	if (filter.hasProjectFilter && !filter.targetProject) return { groups: [] };
	const sqlite = resolveSafeStoreFile(agentDir, "plans.sqlite");
	if (sqlite) {
		try {
			const db = await openPlansSqlite(sqlite.path, sqlite.dir);
			if (!db) return { groups: [] };
			try {
				const rows = (
					db.prepare("SELECT * FROM plans ORDER BY updated_at DESC, plan_id ASC").all() as Rec[]
				).filter((r) => matchesPlanRow(r, filter));
				if (rows.length === 0) return { groups: [] };
				const hasMembers = Boolean(
					db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='swarm_members'").get(),
				);
				const tc = new Map(
					(db.prepare("SELECT plan_id, COUNT(*) AS cnt FROM tickets GROUP BY plan_id").all() as Rec[]).map(
						(r) => [asStr(r.plan_id) ?? "", Number(r.cnt ?? 0)],
					),
				);
				const mc = hasMembers
					? new Map(
							(
								db
									.prepare("SELECT plan_id, COUNT(*) AS cnt FROM swarm_members GROUP BY plan_id")
									.all() as Rec[]
							).map((r) => [asStr(r.plan_id) ?? "", Number(r.cnt ?? 0)]),
						)
					: new Map<string, number>();
				const items = rows.flatMap((r) => {
					const id = asStr(r.plan_id) ?? "";
					const s = toPlanSummary(r, tc.get(id) ?? 0, mc.get(id) ?? 0, "sqlite");
					return s ? [s] : [];
				});
				return { groups: groupPlanSummaries(items) };
			} finally {
				db.close();
			}
		} catch {
			return { groups: [] };
		}
	}
	const json = resolveSafeStoreFile(agentDir, "plans-ledger.json");
	if (!json) return { groups: [] };
	try {
		const parsed = readPlansLedgerJson(json.path);
		const rawPlans = asRec(parsed?.plans);
		if (!rawPlans) return { groups: [] };
		const tc = groupByPlanId(parsed?.tickets);
		const mc = groupByPlanId(parsed?.members);
		const items = Object.values(rawPlans).flatMap((entry) => {
			const rec = asRec(entry);
			if (!rec || !matchesPlanRow(rec, filter)) return [];
			const id = asStr(rec.planId ?? rec.plan_id) ?? "";
			const mCount = mc.get(id)?.length ?? extractRecordList(rec.members).length;
			const s = toPlanSummary(rec, tc.get(id)?.length ?? 0, mCount, "jsonl");
			return s ? [s] : [];
		});
		return { groups: groupPlanSummaries(items) };
	} catch {
		return { groups: [] };
	}
}

function wireRoutineEvents(ctx: NshHostContext, opsHandlers: Record<string, RpcHandler>): void {
	const unsub = ctx.backend.bots?.dispatch?.onEvent?.((ev) =>
		emitSchedule(ctx, "routine", ev.taskId ?? undefined),
	);
	if (unsub) ctx.onClose?.(unsub);
	for (const method of [
		"ops.createSchedule",
		"ops.updateSchedule",
		"ops.triggerScheduleNow",
		"ops.deleteSchedule",
		"ops.enableScheduleTemplate",
	]) {
		const orig = opsHandlers[method];
		if (!orig) continue;
		opsHandlers[method] = async (...args: unknown[]) => {
			const res = await orig(...args);
			const id =
				res && typeof res === "object" && "id" in res && typeof res.id === "string"
					? res.id
					: res &&
							typeof res === "object" &&
							"schedule" in res &&
							res.schedule &&
							typeof res.schedule === "object" &&
							"id" in res.schedule &&
							typeof res.schedule.id === "string"
						? res.schedule.id
						: typeof args[0] === "string"
							? args[0]
							: undefined;
			emitSchedule(ctx, "routine", id);
			return res;
		};
	}
}

/**
 * Builds the strict method-whitelist RPC router covering all `DroneClient` namespaces:
 * `sessions.*`, `workspace.*`, `knowledge.*`, `memory.*`, `literature.*`, `ops.*`,
 * `settings.*`, `extensions.*`, and `statusBar.*`.
 */
export function createNshRouter(ctx: NshHostContext): NshRouter {
	const opsHandlers = createOpsHandlers(ctx);
	wireRoutineEvents(ctx, opsHandlers);
	const handlers = new Map<string, RpcHandler>(
		Object.entries({
			...createSessionHandlers(ctx),
			...createArtifactCommentHandlers(ctx),
			...createWorkspaceHandlers(ctx),
			...createHarnessConfigHandlers(ctx),
			...createKnowledgeHandlers(ctx),
			...createMemoryHandlers(ctx),
			...createLiteratureHandlers(ctx),
			...opsHandlers,
			...createCalendarOps(ctx),
			...createResearchPlanHandlers(ctx),
			"researchPlans.listGrouped": (raw) => listGroupedPlans(ctx.agentDir, raw),
			...createRsiAuditHandlers(ctx),
			...createSettingsHandlers(ctx),
			...createSkillRepoRemover(ctx),
			...createTelemetryHandlers(ctx),
			...createUpdateHandlers(ctx),
		}),
	);

	return {
		async invoke(method: string, args: unknown[]): Promise<unknown> {
			const handler = handlers.get(method);
			if (!handler) throw new NshHostError("METHOD_NOT_FOUND", "Unknown RPC method");
			return handler(...args);
		},
		listMethods(): string[] {
			return [...handlers.keys()].sort();
		},
	};
}
