import { realpathSync } from "node:fs";
import type { BotScheduleEntry, DroneRuntime, HandoffRecord, SessionEvent } from "@drone/shared";
import type { BotHostRuntime } from "../bots/host-runtime";
import type { PiBotsDefinition, PiBotsHandoffRecord, PiBotsRunRecord } from "../extensions/pi-bots-store";
import { createLogger } from "../log";
import { dailyWorkspaceDir } from "../memory/placement";
import { PermissionGate } from "../permissions/gate";
import type { HandoffServicePort } from "../services/bots";
import { mapHandoffRecord } from "../services/bots-mappers";
import { createBackgroundJobsGate } from "../services/p5-background-jobs-service";
import { getAgentDir, hasTrustRequiringProjectResources } from "../session-engine/sdk";
import type { SessionService } from "../session-service";
import type { SubagentUsage } from "../tools/subagent/runner";
import type {
	DispatchBotDescriptor,
	DispatchBudgetOverrides,
	DispatchHost,
	DispatchRunInput,
	DispatchRunResult,
	RoutineScreen,
} from "./dispatcher";
import type { RoutineBot } from "./intake";
import { DispatchService } from "./service";

const log = createLogger("dispatch-host");

export const DEFAULT_DISPATCH_BUDGET = {
	maxEffectiveTokens: 500_000,
	maxWallMs: 60 * 60 * 1000,
	maxTurns: 40,
} as const;

export interface ResolvedDispatchBudget {
	readonly maxEffectiveTokens: number;
	readonly maxWallMs: number;
	readonly maxTurns: number;
}

function capDownward(field: string, override: number | undefined, fallback: number): number {
	if (override === undefined) return fallback;
	if (typeof override !== "number" || !Number.isFinite(override) || override < 1) {
		throw new RangeError(`Invalid dispatch budget override for ${field}: must be a finite number >= 1`);
	}
	return Math.min(fallback, Math.floor(override));
}

/** Clamps optional budget overrides strictly downward (never looser than host defaults); fails closed on invalid values. */
export function clampDispatchBudget(overrides?: DispatchBudgetOverrides): ResolvedDispatchBudget {
	if (
		overrides !== undefined &&
		(typeof overrides !== "object" || overrides === null || Array.isArray(overrides))
	) {
		throw new RangeError("Invalid dispatch budget overrides: expected an object");
	}
	return {
		maxEffectiveTokens: capDownward(
			"maxEffectiveTokens",
			overrides?.maxEffectiveTokens,
			DEFAULT_DISPATCH_BUDGET.maxEffectiveTokens,
		),
		maxWallMs: capDownward("maxWallMs", overrides?.maxWallMs, DEFAULT_DISPATCH_BUDGET.maxWallMs),
		maxTurns: capDownward("maxTurns", overrides?.maxTurns, DEFAULT_DISPATCH_BUDGET.maxTurns),
	};
}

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
		return await bots.readRoster({ projectTrusted: false });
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

interface UsageAccumulator {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

function readNum(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function accumulateMessageUsage(acc: UsageAccumulator, rawUsage: unknown): void {
	if (!rawUsage || typeof rawUsage !== "object") return;
	const u = rawUsage as Record<string, unknown>;
	acc.input += readNum(u.input ?? u.inputTokens);
	acc.output += readNum(u.output ?? u.outputTokens);
	acc.cacheRead += readNum(u.cacheRead ?? u.cacheReadTokens);
	acc.cacheWrite += readNum(u.cacheWrite ?? u.cacheWriteTokens);
	const rawCost = u.cost;
	if (typeof rawCost === "number") acc.cost += readNum(rawCost);
	else if (rawCost && typeof rawCost === "object")
		acc.cost += readNum((rawCost as Record<string, unknown>).total);
	else acc.cost += readNum(u.costUsd);
}

function toSubagentUsage(acc: UsageAccumulator, fallbackTokens: number): SubagentUsage | undefined {
	let input = acc.input;
	const total = acc.input + acc.output + acc.cacheRead + acc.cacheWrite;
	if (total === 0 && fallbackTokens > 0) input = fallbackTokens;
	const finalTotal = input + acc.output + acc.cacheRead + acc.cacheWrite;
	if (finalTotal === 0 && acc.cost === 0) return undefined;
	return {
		input,
		output: acc.output,
		cacheRead: acc.cacheRead,
		cacheWrite: acc.cacheWrite,
		cost: acc.cost,
		totalTokens: { tokens: finalTotal },
	};
}

export interface DispatchSessionRunner {
	createSession: SessionService["createSession"];
	prompt: (sessionId: string, text: string) => Promise<unknown>;
	closeSession: SessionService["closeSession"];
	abort?: (sessionId: string) => Promise<void> | void;
	onEvent?: (listener: (sessionId: string, event: SessionEvent) => void) => () => void;
	bots: Pick<BotHostRuntime, "store">;
}

async function resolveDispatchOutcome(
	sessions: DispatchSessionRunner,
	agentDir: string,
	handoffs: Pick<HandoffServicePort, "get">,
	parentSessionId: string,
	botId: string,
	startedAt: number,
	observed: { handoffId?: string; runId?: string },
): Promise<{ handoff: HandoffRecord | null; fallbackTokens: number }> {
	let matchedRun: PiBotsRunRecord | undefined;
	let piHandoff: PiBotsHandoffRecord | undefined;
	let handoff: HandoffRecord | null = null;
	if (observed.handoffId) handoff = await handoffs.get(observed.handoffId).catch(() => null);
	try {
		const store = await sessions.bots.store();
		const runs = store.listRunRecords({ parentSessionId, to: botId, limit: 5 }, agentDir);
		matchedRun = (observed.runId ? runs.find((r) => r.runId === observed.runId) : undefined) ?? runs[0];
		const handoffId = observed.handoffId ?? matchedRun?.handoffId;
		if (!handoff && handoffId) {
			handoff = await handoffs.get(handoffId).catch(() => null);
			if (!handoff) {
				piHandoff = store.readHandoff(handoffId, agentDir);
				if (piHandoff) handoff = mapHandoffRecord(piHandoff, matchedRun);
			}
		}
		if (!handoff) {
			piHandoff = store
				.listHandoffs({ botId, limit: 5 }, agentDir)
				.find((h) => (Date.parse(h.createdAt) || 0) >= startedAt - 1_000);
			if (piHandoff) handoff = mapHandoffRecord(piHandoff, matchedRun);
		}
	} catch {
		// Store read is best-effort; handoff from service port still applies.
	}
	const fallbackTokens = readNum(matchedRun?.tokenUsage) || readNum(piHandoff?.tokenUsage);
	return { handoff, fallbackTokens };
}

/** Runs `/bot run` in a temporary session, enforcing tightened budgets and returning real handoff + usage. */
export async function executeBotDispatchCommand(
	sessions: DispatchSessionRunner,
	agentDir: string,
	handoffs: Pick<HandoffServicePort, "get">,
	input: DispatchRunInput,
): Promise<DispatchRunResult> {
	const budget = clampDispatchBudget(input.budget);
	if (input.signal.aborted) return { exitCode: 1, error: "dispatch-aborted" };
	const startedAt = Date.now();
	const meta = await sessions.createSession({ cwd: input.cwd });
	const watchedSessions = new Set<string>([meta.sessionId]);
	const usageAcc: UsageAccumulator = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
	const observed: { handoffId?: string; runId?: string } = {};
	let turns = 0;
	let abortReason: string | undefined;

	const triggerAbort = (reason: string) => {
		if (!abortReason) abortReason = reason;
		void Promise.resolve(sessions.abort?.(meta.sessionId)).catch(() => undefined);
	};
	const onSignalAbort = () => triggerAbort("dispatch-aborted");
	input.signal.addEventListener("abort", onSignalAbort, { once: true });
	if (input.signal.aborted) triggerAbort("dispatch-aborted");

	const wallTimer = setTimeout(() => triggerAbort("budget-wall-ms-exceeded"), budget.maxWallMs);
	wallTimer.unref?.();

	const unsub = sessions.onEvent?.((sessionId, event) => {
		if (!watchedSessions.has(sessionId)) return;
		if (event.type === "subagent_lifecycle") {
			if (event.childSessionId) watchedSessions.add(event.childSessionId);
			if (event.runId) observed.runId = event.runId;
			if (event.handoffId) observed.handoffId = event.handoffId;
		} else if (event.type === "subagent_run") {
			const run = event.run as { childSessionId?: string; runId?: string; handoffId?: string } | undefined;
			if (run?.childSessionId) watchedSessions.add(run.childSessionId);
			if (run?.runId) observed.runId = run.runId;
			if (run?.handoffId) observed.handoffId = run.handoffId;
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			accumulateMessageUsage(usageAcc, (event.message as { usage?: unknown }).usage);
			turns += 1;
			const effectiveTokens = usageAcc.input + usageAcc.output + usageAcc.cacheWrite;
			if (effectiveTokens > budget.maxEffectiveTokens) triggerAbort("budget-tokens-exceeded");
			else if (turns > budget.maxTurns) triggerAbort("budget-turns-exceeded");
		}
	});

	let runError: string | undefined;
	try {
		if (!abortReason && !input.signal.aborted) {
			const command = `/bot run ${input.bot.id} --source ${input.source} ${input.prompt}`;
			await sessions.prompt(meta.sessionId, command);
		}
	} catch (error) {
		runError = error instanceof Error ? error.message : String(error);
	} finally {
		if (wallTimer) clearTimeout(wallTimer);
		input.signal.removeEventListener("abort", onSignalAbort);
		unsub?.();
		await sessions.closeSession(meta.sessionId).catch(() => undefined);
	}

	const { handoff, fallbackTokens } = await resolveDispatchOutcome(
		sessions,
		agentDir,
		handoffs,
		meta.sessionId,
		input.bot.id,
		startedAt,
		observed,
	);
	const usage = toSubagentUsage(usageAcc, fallbackTokens);
	const error = runError ?? abortReason;
	if (error) {
		return { exitCode: 1, error, ...(handoff ? { handoff } : {}), ...(usage ? { usage } : {}) };
	}
	return { exitCode: 0, ...(handoff ? { handoff } : {}), ...(usage ? { usage } : {}) };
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
		screen: sessions.fastbrain?.screen,
		runBotCommand: (input) => executeBotDispatchCommand(sessions, agentDir, options.handoffs, input),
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
