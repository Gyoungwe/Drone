import type {
	ResearchPlansListGroupedInput,
	ResearchPlansListGroupedResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { CalendarStore, CalendarStoreError } from "../dispatch/calendar-store";
import { loadPiBotsStoreSync } from "../extensions/pi-bots-bridge";
import { PluginRegistryStore } from "../plugins/registry";
import { wirePluginSecurityRuntime } from "../plugins/runtime-wiring";
import { registerHostPluginSecurityContext } from "../plugins/session-skill-env";
import { createHostLsCompatCompleter } from "../session-engine/ls-compat-completer";
import { hostMcpTransportPool } from "../session-engine/mcp-transport-pool";
import { createArtifactCommentHandlers } from "./handlers/artifact-comments";
import { createComputeRemoteHandlers } from "./handlers/compute-remote";
import { createHarnessConfigHandlers } from "./handlers/harness-config";
import { createKnowledgeHandlers } from "./handlers/knowledge";
import { createLiteratureHandlers } from "./handlers/literature";
import { createMcpAppsHandlers } from "./handlers/mcp-apps";
import { createMemoryHandlers } from "./handlers/memory";
import { createOpsHandlers } from "./handlers/ops";
import { createPluginHandlers } from "./handlers/plugins";
import {
	createDefaultPluginAccountsDeps,
	createPluginAccountHandlers,
	createPluginAccountResolver,
} from "./handlers/plugins-accounts";
import {
	createPluginPermissionHandlers,
	createPluginPermissionResolver,
} from "./handlers/plugins-permissions";
import { createPluginSidecarHandlers } from "./handlers/plugins-sidecars";
import { createResearchLedgerHandlers } from "./handlers/research-ledger";
import { createResearchPlanHandlers } from "./handlers/research-plans";
import { asRec } from "./handlers/research-plans-board-project";
import { createRsiAuditHandlers } from "./handlers/rsi-audit";
import { createTelemetryHandlers } from "./handlers/session-telemetry";
import { createSessionHandlers } from "./handlers/sessions";
import { createSettingsHandlers } from "./handlers/settings";
import { createSkillRepoRemover } from "./handlers/skills-remove";
import { createSlidesHandlers } from "./handlers/slides";
import { createUiOverridesHandlers } from "./handlers/ui-overrides";
import { createUiViewsHandlers } from "./handlers/ui-views";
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

async function listGroupedPlans(
	ctx: NshHostContext,
	rawInput?: unknown,
): Promise<ResearchPlansListGroupedResult> {
	const store = loadPiBotsStoreSync(ctx.extensionRoots);
	if (!store) return { groups: [] };
	const input = asRec(rawInput) as ResearchPlansListGroupedInput | null;
	const hasProject = input !== null && Object.hasOwn(input, "projectDir") && input.projectDir !== undefined;
	const res = store.readGroupedPlansOverview(
		ctx.agentDir,
		hasProject ? { projectDir: input.projectDir } : undefined,
	);
	if (!res.ok) return { groups: [] };
	return {
		groups: res.groups.map((g) => ({
			projectDir: g.projectDir,
			projectName: g.projectName,
			updatedAt: g.updatedAt,
			planCount: g.planCount,
			plans: g.plans.map((p) => ({
				planId: p.planId,
				title: p.title,
				...(p.projectDir ? { projectDir: p.projectDir } : {}),
				...(p.projectName ? { projectName: p.projectName } : {}),
				...(p.sessionId ? { sessionId: p.sessionId } : {}),
				status: p.status,
				storageBackend: p.storageBackend,
				ticketCount: p.ticketCount,
				memberCount: p.memberCount,
				createdAt: p.createdAt,
				updatedAt: p.updatedAt,
			})),
		})),
	};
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

function wireHostPluginAccountDeps(ctx: NshHostContext) {
	const baseAccountDeps = createDefaultPluginAccountsDeps(ctx.agentDir);
	const pluginSecurityRuntime = wirePluginSecurityRuntime({
		accountStore: baseAccountDeps.accountStore,
		grantService: baseAccountDeps.grantService,
		pool: hostMcpTransportPool,
		agentDir: ctx.agentDir,
	});
	const engine = ctx.backend.sessionEngine;
	const completeLsPrompt =
		ctx.backend.completeLsPrompt ??
		(engine
			? createHostLsCompatCompleter({
					models: ctx.backend.models,
					getModelRuntime: () => engine.getModelRuntime(),
				})
			: undefined);
	const unregisterSkillSecurity = registerHostPluginSecurityContext(ctx.agentDir, {
		accountStore: baseAccountDeps.accountStore,
		grantService: baseAccountDeps.grantService,
		injector: pluginSecurityRuntime.injector,
		redactor: pluginSecurityRuntime.redactor,
		registry: new PluginRegistryStore(ctx.agentDir),
		warmAccount: (accountId) => pluginSecurityRuntime.warmAccount(accountId),
		disposeMcpServer: (serverId) => hostMcpTransportPool.disposeServer(serverId),
		reloadMcpSessions: (cwd) => ctx.backend.sessions?.reloadMcpSessions?.(cwd) ?? Promise.resolve(undefined),
		emitAccountsChanged: (payload) => ctx.emitEvent({ type: "accounts.changed", ...payload }),
		...(completeLsPrompt ? { completeLsPrompt } : {}),
	});
	ctx.onClose?.(() => {
		unregisterSkillSecurity();
		pluginSecurityRuntime.dispose();
	});
	return { ...baseAccountDeps, securityRuntime: pluginSecurityRuntime };
}

/**
 * Builds the strict method-whitelist RPC router covering all `DroneClient` namespaces:
 * `sessions.*`, `workspace.*`, `knowledge.*`, `memory.*`, `literature.*`, `ops.*`,
 * `settings.*`, `extensions.*`, and `statusBar.*`.
 */
export function createNshRouter(ctx: NshHostContext): NshRouter {
	const opsHandlers = createOpsHandlers(ctx);
	wireRoutineEvents(ctx, opsHandlers);
	const pluginAccountDeps = wireHostPluginAccountDeps(ctx);
	const pluginSidecars = createPluginSidecarHandlers(ctx);
	const sessionHandlers = createSessionHandlers(ctx);
	const createSlideSession = async (cwd: string, title?: string): Promise<string> => {
		const summary = await sessionHandlers["sessions.create"]?.({ cwd, title });
		const id =
			summary && typeof summary === "object" && "id" in summary && typeof summary.id === "string"
				? summary.id.trim()
				: "";
		if (!id) throw new NshHostError("INTERNAL_ERROR", "Failed to create slide session");
		return id;
	};
	const handlers = new Map<string, RpcHandler>(
		Object.entries({
			...sessionHandlers,
			...createArtifactCommentHandlers(ctx),
			...createWorkspaceHandlers(ctx),
			...createHarnessConfigHandlers(ctx),
			...createKnowledgeHandlers(ctx),
			...createMemoryHandlers(ctx),
			...createLiteratureHandlers(ctx),
			...createMcpAppsHandlers(ctx),
			...opsHandlers,
			...createPluginHandlers(ctx, {
				accountResolver: createPluginAccountResolver(ctx.agentDir, pluginAccountDeps),
				permissionResolver: createPluginPermissionResolver(ctx.agentDir),
				sidecarResolver: pluginSidecars.sidecarResolver,
				grantService: pluginAccountDeps.grantService,
			}),
			...createPluginAccountHandlers(ctx, pluginAccountDeps),
			...createPluginPermissionHandlers(ctx),
			...pluginSidecars.handlers,
			...createComputeRemoteHandlers(ctx),
			...createCalendarOps(ctx),
			...createResearchLedgerHandlers(ctx),
			...createResearchPlanHandlers(ctx),
			"researchPlans.listGrouped": (raw) => listGroupedPlans(ctx, raw),
			...createRsiAuditHandlers(ctx),
			...createSettingsHandlers(ctx),
			...createSkillRepoRemover(ctx),
			...createSlidesHandlers(ctx, { createSession: createSlideSession }),
			...createTelemetryHandlers(ctx),
			...createUiOverridesHandlers(ctx),
			...createUiViewsHandlers(ctx),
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
