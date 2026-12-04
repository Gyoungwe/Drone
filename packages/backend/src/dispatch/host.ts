import { realpathSync } from "node:fs";
import type { BotScheduleEntry, DroneRuntime } from "@drone/shared";
import type { BotHostRuntime } from "../bots/host-runtime";
import { createRoutineScreen, type RoutineScreen } from "../decisions/routine-screening";
import type { PiBotsDefinition } from "../extensions/pi-bots-store";
import { createLogger } from "../log";
import { dailyWorkspaceDir } from "../memory/placement";
import { PermissionGate } from "../permissions/gate";
import type { HandoffServicePort } from "../services/bots";
import { createBackgroundJobsGate } from "../services/p5-background-jobs-service";
import { getAgentDir, hasTrustRequiringProjectResources } from "../session-engine/sdk";
import type { SessionService } from "../session-service";
import type { DispatchBotDescriptor, DispatchHost, DispatchRunInput, DispatchRunResult } from "./dispatcher";
import type { RoutineBot } from "./intake";
import { DispatchService } from "./service";

const log = createLogger("dispatch-host");

/** 后台工作没有人在场：子会话里需要询问的操作一律拒绝，不弹任何窗。 */
export function unattendedGate(): PermissionGate {
	const gate: PermissionGate = new PermissionGate(
		(request) => gate.respond(request.id, "deny"),
		undefined,
		() => false,
	);
	return gate;
}

async function readRoster(bots: BotHostRuntime): Promise<PiBotsDefinition[]> {
	try {
		const store = await bots.store();
		const bundled = bots.bundled();
		return store.readBotRoster({
			projectTrusted: false,
			agentDir: bots.agentDir(),
			...(bundled
				? {
						bundledDirs: [
							{
								dir: bundled.dir,
								protectedIds: ["main", "analysis", "knowledge", "literature", "review"],
							},
						],
						verifyBundled: (bot) => bots.verifyBundled(bot.sourcePath, bot.sha256),
					}
				: {}),
		});
	} catch {
		return [];
	}
}

function toDescriptor(bot: PiBotsDefinition): DispatchBotDescriptor {
	return {
		id: bot.id,
		name: bot.name,
		enabled: bot.enabled,
		bundled: bot.bundled,
		bundledVerified: bot.bundledVerified,
		idDerived: bot.idDerived,
		sourcePath: bot.sourcePath,
		sha256: bot.sha256,
		...(bot.verificationError ? { verificationError: bot.verificationError } : {}),
	};
}

/** 有例行任务的 bot（用户级与自带，编号去重后）。 */
export async function routineBots(bots: BotHostRuntime): Promise<RoutineBot[]> {
	const roster = await readRoster(bots);
	return roster
		.filter((entry) => entry.schedule.length > 0)
		.map((entry) => {
			const schedule = entry.schedule as unknown as BotScheduleEntry[];
			return {
				botId: entry.id,
				botName: entry.name,
				schedule: entry.enabled ? schedule : schedule.map((item) => ({ ...item, enabled: false })),
			};
		});
}

export interface HostDispatchDeps {
	agentDir: string;
	bots: BotHostRuntime;
	/** Execute `/bot run <id> --source channel|schedule <prompt>` in a session for `cwd`. */
	runBotCommand: (input: DispatchRunInput) => Promise<DispatchRunResult>;
	/** 项目信任决定（trust.json）；判定见 unattendedProjectTrusted。 */
	trustDecision: (realDir: string) => boolean | null;
	dailyDir?: string;
	/** 例行任务筛选（决策模型落点）；缺省不筛。 */
	screen?: RoutineScreen;
}

export function unattendedProjectTrusted(
	dir: string,
	trustDecision: HostDispatchDeps["trustDecision"],
): boolean {
	return trustDecision(realpathSync(dir)) ?? !hasTrustRequiringProjectResources(dir);
}

/** 宿主能力：名册、本进程内的确认（只读）、后台开关与用量、信任、日常空间、`/bot run` 唤醒。 */
export function createHostDispatchHost(deps: HostDispatchDeps): DispatchHost {
	const backgroundJobs = createBackgroundJobsGate({ agentDir: deps.agentDir, clock: () => new Date() });
	return {
		findBot: async (botId) => {
			const found = (await readRoster(deps.bots)).find((b) => b.id === botId);
			return found ? toDescriptor(found) : undefined;
		},
		isConfirmed: (bot) => deps.bots.isConfirmed(bot.sourcePath, bot.sha256),
		background: (cwd) => backgroundJobs.getStatus(cwd),
		recordUsage: (cwd, usage) => backgroundJobs.recordUsage(cwd, usage),
		projectTrusted: (dir) => unattendedProjectTrusted(dir, deps.trustDecision),
		dailyDir: deps.dailyDir ?? dailyWorkspaceDir(),
		...(deps.screen ? { screen: deps.screen } : {}),
		run: (input) => deps.runBotCommand(input),
	};
}

/**
 * 应用启动时起一份分派器（频道监听、例行任务定时、启动恢复），随后端销毁时停；用户确认
 * bot 后重新判定等确认的任务。后台唤醒统一发送 `/bot run <id> --source channel|schedule <prompt>`。
 */
export function startHostDispatch(
	sessions: SessionService,
	runtime: Pick<DroneRuntime, "registerDisposable">,
	options: { dailyDiscovery?: boolean; handoffs: Pick<HandoffServicePort, "get" | "markHandled"> },
): DispatchService {
	const agentDir = getAgentDir();
	const host = createHostDispatchHost({
		agentDir,
		bots: sessions.bots,
		trustDecision: (dir) => sessions.projectTrust.store.get(dir),
		screen: createRoutineScreen(sessions.decisionModel),
		runBotCommand: async (input) => {
			const meta = await sessions.createSession({ cwd: input.cwd });
			try {
				const command = `/bot run ${input.bot.id} --source ${input.source} ${input.prompt}`;
				await sessions.prompt(meta.sessionId, command);
				return { exitCode: 0 };
			} catch (error) {
				return {
					exitCode: 1,
					error: error instanceof Error ? error.message : String(error),
				};
			} finally {
				await sessions.closeSession(meta.sessionId).catch(() => undefined);
			}
		},
	});
	const service = new DispatchService({
		agentDir,
		host,
		routineBots: () => routineBots(sessions.bots),
		handoffs: options.handoffs,
	});
	const unsubscribe = sessions.bots.onConfirmed(() => void service.confirmed());
	runtime.registerDisposable?.({
		dispose: async () => {
			unsubscribe();
			await service.stop();
		},
	});
	if (options.dailyDiscovery === false) return service;
	void service
		.start()
		.catch((error: unknown) => log.error("host dispatcher did not start", { error: String(error) }));
	return service;
}
