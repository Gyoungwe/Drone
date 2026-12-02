import { realpathSync } from "node:fs";
import type { DroneRuntime } from "@drone/shared";
import type { BotEntry } from "../bots/catalog";
import { botEnabled } from "../bots/definition";
import type { BotRuntime } from "../bots/runtime";
import { createRoutineScreen, type RoutineScreen } from "../decisions/routine-screening";
import { createLogger } from "../log";
import { dailyWorkspaceDir } from "../memory/placement";
import { PermissionGate } from "../permissions/gate";
import type { DailyDiscoveryService } from "../services/daily-discovery";
import type { KnowledgeMaintenanceService } from "../services/knowledge-maintenance";
import { createBackgroundJobsGate } from "../services/p5-background-jobs-service";
import { getAgentDir, hasTrustRequiringProjectResources } from "../session-engine/sdk";
import type { SessionService } from "../session-service";
import { type RunSubagentDeps, runSubagent } from "../tools/subagent/runner";
import type { DispatchHost, DispatchRunInput, DispatchRunResult } from "./dispatcher";
import type { RoutineBot } from "./intake";
import { DispatchService } from "./service";

const log = createLogger("dispatch-host");

/** 后台工作没有人在场：子会话里需要询问的操作一律拒绝，不弹任何窗（bot 确认也不会到这里，分派器先判）。 */
export function unattendedGate(): PermissionGate {
	const gate: PermissionGate = new PermissionGate(
		(request) => gate.respond(request.id, "deny"),
		undefined,
		() => false,
	);
	return gate;
}

/** 同一个 bot 编号在名册里可能有自带与用户覆盖两份：用户的那份在前。 */
async function rosterById(bots: BotRuntime): Promise<Map<string, BotEntry>> {
	const byId = new Map<string, BotEntry>();
	const catalog = await bots.catalog(undefined, false);
	for (const entry of [...catalog].sort(
		(a, b) => Number(a.source === "builtin") - Number(b.source === "builtin"),
	))
		if (!byId.has(entry.bot.id)) byId.set(entry.bot.id, entry);
	return byId;
}

/**
 * 有例行任务的 bot（用户级与自带，编号去重后）。停用的 bot 的每条例行任务都按关着交出去：
 * 不触发、不进「即将运行」，游标照关掉的任务清掉（重新启用时不补跑停用期间错过的）。
 */
export async function routineBots(bots: BotRuntime): Promise<RoutineBot[]> {
	return [...(await rosterById(bots)).values()]
		.filter((entry) => entry.bot.schedule?.length)
		.map((entry) => {
			const schedule = entry.bot.schedule ?? [];
			return {
				botId: entry.bot.id,
				botName: entry.name,
				schedule: botEnabled(entry.bot) ? schedule : schedule.map((item) => ({ ...item, enabled: false })),
			};
		});
}

export interface HostDispatchDeps {
	agentDir: string;
	bots: BotRuntime;
	/** 运行器依赖（不含 bots 与 gate：分派器自己给无人值守的闸门）。 */
	runner: Omit<RunSubagentDeps, "bots" | "gate">;
	/** 项目信任决定（trust.json）；判定见 unattendedProjectTrusted。 */
	trustDecision: (realDir: string) => boolean | null;
	dailyDir?: string;
	/** 例行任务筛选（决策模型落点）；缺省不筛。 */
	screen?: RoutineScreen;
}

/**
 * 无人值守的项目信任：保存过的决定优先（保存过「不信任」就不跑，对齐 Pi 1.6+）；
 * 没做过决定时，只有不含需要信任的资源的目录才算受信任（无人可问，不按 defaultProjectTrust 放宽）。
 */
export function unattendedProjectTrusted(
	dir: string,
	trustDecision: HostDispatchDeps["trustDecision"],
): boolean {
	return trustDecision(realpathSync(dir)) ?? !hasTrustRequiringProjectResources(dir);
}

/** 宿主能力：名册、本进程内的确认（只读）、后台开关与用量、信任、日常空间、运行器与交接回读。 */
export function createHostDispatchHost(deps: HostDispatchDeps): DispatchHost {
	const backgroundJobs = createBackgroundJobsGate({ agentDir: deps.agentDir, clock: () => new Date() });
	const gate = unattendedGate();
	return {
		findBot: async (botId) => (await rosterById(deps.bots)).get(botId),
		isConfirmed: (bot) => deps.bots.confirmations.has(bot.path, bot.bot.digest),
		background: (cwd) => backgroundJobs.getStatus(cwd),
		recordUsage: (cwd, usage) => backgroundJobs.recordUsage(cwd, usage),
		projectTrusted: (dir) => unattendedProjectTrusted(dir, deps.trustDecision),
		dailyDir: deps.dailyDir ?? dailyWorkspaceDir(),
		...(deps.screen ? { screen: deps.screen } : {}),
		run: async (input: DispatchRunInput): Promise<DispatchRunResult> => {
			const result = await runSubagent(
				{ ...deps.runner, bots: deps.bots, gate },
				{ ...input, projectTrusted: true },
			);
			const run = result.sessionId ? await deps.bots.index().findByChildSession(result.sessionId) : undefined;
			const handoff = run?.handoffId ? await deps.bots.handoffs.get(run.handoffId) : null;
			return {
				exitCode: result.exitCode,
				...(result.error ? { error: result.error } : {}),
				usage: result.usage,
				handoff,
			};
		},
	};
}

/** 原来各自起计时器的两个宿主任务（第 12 块）：改由分派服务的间隔任务表触发。 */
export interface HostIntervalServices {
	dailyDiscovery: Pick<DailyDiscoveryService, "start">;
	knowledgeMaintenance: Pick<KnowledgeMaintenanceService, "start">;
}

/**
 * 应用启动时起一份分派器（频道监听、例行任务定时、启动恢复）与两个间隔任务，随后端销毁时停；用户确认
 * bot 后重新判定等确认的任务。`dailyDiscovery: false`（不要后台计时器的后端）只装不启动。
 */
export function startHostDispatch(
	sessions: SessionService,
	runtime: Pick<DroneRuntime, "registerDisposable">,
	options: { dailyDiscovery?: boolean; defaultCwd?: string },
	intervals?: HostIntervalServices,
): DispatchService {
	const agentDir = getAgentDir();
	const host = createHostDispatchHost({
		agentDir,
		bots: sessions.bots,
		runner: {
			nativeChildren: () => {
				const integration = sessions.options.desktopIntegration?.nativeRuntime;
				return integration
					? {
							integration,
							register: (entry) => sessions.registerChildSession(entry),
							pluginRuntimeDirectory: sessions.options.desktopIntegration?.pluginRuntimeDirectory,
						}
					: undefined;
			},
			getModelRuntime: () => sessions.getModelRuntime(),
			getSubagentModel: (agentName) => sessions.modelSettings.getSubagentModel(agentName),
			traces: sessions.traces,
		},
		trustDecision: (dir) => sessions.projectTrust.store.get(dir),
		screen: createRoutineScreen(sessions.decisionModel),
	});
	const service = new DispatchService({
		agentDir,
		host,
		routineBots: () => routineBots(sessions.bots),
		handoffs: sessions.bots.handoffs,
	});
	const unsubscribe = sessions.bots.onConfirmed(() => void service.confirmed());
	runtime.registerDisposable?.({
		dispose: async () => {
			unsubscribe();
			await service.stop();
		},
	});
	if (options.dailyDiscovery === false) return service;
	intervals?.dailyDiscovery.start(service.intervals.every);
	intervals?.knowledgeMaintenance.start(options.defaultCwd ?? process.cwd(), service.intervals.every);
	void service
		.start()
		.catch((error: unknown) => log.error("host dispatcher did not start", { error: String(error) }));
	return service;
}
