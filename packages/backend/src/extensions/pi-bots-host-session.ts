import { mergeTrustTiers, parseTrustTier, resolveTrustTier } from "@gyoungwe/drone-contracts/permissions";
import { BOT_ID_PATTERN } from "../bots/catalog";
import { createLogger } from "../log";
import type { EventBus } from "../session-engine/sdk";
import type { ChildPermissionContextRegistry } from "../tools/subagent/child-permission-context";
import {
	createChildPermissionModeResolver,
	summarizeChildTask,
} from "../tools/subagent/child-permission-context";
import { type ChildProjectTrust, resolveChildProjectTrust } from "../tools/subagent/child-settings";
import { spawnBotChildSession } from "../tools/subagent/runner";
import { getChildEventCaller } from "./child-event-bus";
import { PI_BOTS_EVENTS } from "./pi-bots-events";
import type { PiBotsHostDeps } from "./pi-bots-host";
import type { PiBotsDefinition } from "./pi-bots-store";

const log = createLogger("pi-bots-host-session");
type BusPayload = Record<string, unknown>;
const isV1 = (raw: unknown): raw is BusPayload & { reply?: (value: unknown) => void } =>
	Boolean(raw) && typeof raw === "object" && (raw as BusPayload).v === 1;
const strList = (value: unknown) =>
	Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];

interface SpawnRunContext {
	depth?: unknown;
	parentHasUser?: unknown;
	background?: unknown;
	task?: unknown;
	taskSummary?: unknown;
	runId?: unknown;
	resumeSessionFile?: unknown;
	tainted?: unknown;
	trustTier?: unknown;
	taintSources?: unknown;
	runDir?: unknown;
	protectedDataDirs?: unknown;
	isolationVerified?: unknown;
	bot?: {
		name?: unknown;
		sourcePath?: unknown;
		mcpServers?: unknown;
		memoryAccess?: PiBotsDefinition["memoryAccess"];
	};
}

const nonEmptyStr = (value: unknown) =>
	typeof value === "string" && value.trim() ? value.trim() : undefined;

const mergeSources = (...lists: (readonly string[] | undefined)[]): string[] => {
	const seen = new Set<string>();
	for (const list of lists) {
		if (!list) continue;
		for (const item of list) {
			const trimmed = item.trim();
			if (trimmed) seen.add(trimmed);
		}
	}
	return [...seen];
};

function resolveSpawnTaint(raw: BusPayload, runContext: SpawnRunContext) {
	const rawSources = strList(raw.taintSources);
	const ctxSources = strList(runContext.taintSources);
	const taintSources = mergeSources(rawSources, ctxSources);
	const rawTier = resolveTrustTier({
		tainted: raw.tainted === true,
		taintSources: rawSources,
		trustTier: parseTrustTier(raw.trustTier),
	});
	const ctxTier = resolveTrustTier({
		tainted: runContext.tainted === true,
		taintSources: ctxSources,
		trustTier: parseTrustTier(runContext.trustTier),
	});
	const trustTier = mergeTrustTiers(rawTier, ctxTier);
	return { taintSources, trustTier, tainted: trustTier !== "internal" };
}

function parseSessionSpawnReq(raw: BusPayload, deps: PiBotsHostDeps) {
	const runContext = (raw.runContext ?? {}) as SpawnRunContext;
	const rawBotId = typeof raw.botId === "string" ? raw.botId : "bot";
	const botId = BOT_ID_PATTERN.test(rawBotId) ? rawBotId : "bot";
	const rawDepth = runContext.depth;
	const depth =
		typeof rawDepth === "number" && Number.isSafeInteger(rawDepth) && rawDepth >= 1 ? rawDepth : 2;
	const isBackground = raw.background === true || runContext.background === true;
	const mcpServers = strList(raw.mcpServers ?? runContext.bot?.mcpServers);
	const promptSegments = strList(raw.promptSegments);
	const taskSummary = summarizeChildTask(
		raw.taskSummary ??
			runContext.taskSummary ??
			raw.task ??
			runContext.task ??
			raw.prompt ??
			promptSegments.at(-1),
	);
	const resumeSessionFile = nonEmptyStr(raw.resumeSessionFile) ?? nonEmptyStr(runContext.resumeSessionFile);
	const { taintSources, trustTier, tainted } = resolveSpawnTaint(raw, runContext);
	const runDir = nonEmptyStr(raw.runDir) ?? nonEmptyStr(runContext.runDir);
	const protectedDataDirs = mergeSources(
		strList(raw.protectedDataDirs),
		strList(runContext.protectedDataDirs),
	);
	const isolationVerified =
		typeof raw.isolationVerified === "boolean"
			? raw.isolationVerified
			: typeof runContext.isolationVerified === "boolean"
				? runContext.isolationVerified
				: undefined;
	return {
		botId,
		botName: botId,
		runId: typeof runContext.runId === "string" ? runContext.runId : "",
		cwd: typeof raw.cwd === "string" ? raw.cwd : deps.cwd,
		tools: strList(raw.tools),
		extensions: strList(raw.extensions),
		skills: strList(raw.skills),
		...(mcpServers.length ? { mcpServers } : {}),
		...(typeof runContext.bot?.sourcePath === "string" ? { sourcePath: runContext.bot.sourcePath } : {}),
		promptSegments,
		...(taskSummary ? { taskSummary } : {}),
		model: typeof raw.model === "string" ? raw.model : undefined,
		memoryAccess: runContext.bot?.memoryAccess,
		parentSessionId: typeof raw.parentSessionId === "string" ? raw.parentSessionId : undefined,
		depth,
		parentHasUser: runContext.parentHasUser === true && !isBackground && Boolean(deps.gate),
		permission: (raw.permission === "full" ? "full" : "ask") as "ask" | "full",
		...(resumeSessionFile ? { resumeSessionFile } : {}),
		...(tainted ? { tainted: true, trustTier } : {}),
		...(taintSources.length ? { taintSources } : {}),
		...(runDir ? { runDir } : {}),
		...(protectedDataDirs.length ? { protectedDataDirs } : {}),
		...(isolationVerified !== undefined ? { isolationVerified } : {}),
	};
}

export function attachSessionSpawn(bus: EventBus, deps: PiBotsHostDeps): () => void {
	return bus.on(PI_BOTS_EVENTS.sessionSpawn, (raw) => {
		if (!isV1(raw) || typeof raw.reply !== "function") return;
		const parsed = parseSessionSpawnReq(raw, deps);
		const { req: boundReq, parentSessionId } = bindSpawnParent(parsed, deps, getChildEventCaller(raw));
		raw.reply(
			Promise.resolve()
				.then(async () => {
					const projectTrust = childProjectTrust(deps, boundReq.cwd);
					const req = { ...boundReq, cwd: projectTrust.cwd };
					const session = await spawnBotChildSession(
						{
							eventBus: bus,
							bots: deps.bots,
							extensionHarness: deps.extensionHarness,
							getModelRuntime: deps.getModelRuntime,
							getSubagentModel: deps.getSubagentModel,
							gate: deps.gate,
							askGate: deps.askGate,
							traces: deps.traces,
							parentMode: deps.parentMode,
							parentModel: deps.parentModel,
							projectTrust,
							agentDir: deps.bots.agentDir(),
							onScheduleUpdated: deps.onScheduleUpdated,
							registerLiveSubagentSession: deps.registerLiveSubagentSession,
							sendLiveSubagentMessage: deps.sendLiveSubagentMessage,
							startLiveSubagentSession: deps.startLiveSubagentSession,
							stopLiveSubagentSession: deps.stopLiveSubagentSession,
						},
						req,
					);
					return attachChildContext(session, req, parentSessionId, deps.childContexts, deps.parentMode);
				})
				.catch((error: unknown) => {
					log.error("pi-bots session spawn failed", { botId: boundReq.botId, error: String(error) });
					throw error;
				}),
		);
	});
}

function bindSpawnParent(
	parsed: ReturnType<typeof parseSessionSpawnReq>,
	deps: PiBotsHostDeps,
	callerSessionId?: string,
): {
	parentSessionId: string | undefined;
	req: ReturnType<typeof parseSessionSpawnReq> & { parentSessionId?: string };
} {
	const boundSessionId = deps.askGate?.boundSessionId?.() || undefined;
	const requestedParentId = parsed.parentSessionId;
	const childCaller = typeof callerSessionId === "string";
	const parentId = childCaller ? callerSessionId : requestedParentId;
	const parentIsBound = !childCaller && Boolean(parentId && parentId === boundSessionId);
	const parentContext = parentIsBound ? undefined : deps.childContexts?.get(parentId);
	const parentIsRegistered = Boolean(parentContext);
	const parentIsTrusted = parentIsBound || parentIsRegistered;
	const parentSessionId = parentIsTrusted ? parentId : boundSessionId;
	const effectiveDepth = parentContext
		? Math.max(parentContext.depth + 1, parsed.depth || 0)
		: childCaller
			? Math.max(2, parsed.depth || 0)
			: Math.max(1, parsed.depth);
	const effectiveParentHasUser = parentIsBound && parsed.parentHasUser;
	const mergedTaintSources = mergeSources(parentContext?.taintSources, parsed.taintSources);
	const effectiveTrustTier = mergeTrustTiers(resolveTrustTier(parentContext), resolveTrustTier(parsed));
	const effectiveTainted = effectiveTrustTier !== "internal";
	const effectiveRunDir = parentContext?.runDir ?? parsed.runDir;
	const mergedProtectedDataDirs = mergeSources(parentContext?.protectedDataDirs, parsed.protectedDataDirs);
	const parentHasRunDirGuard = Boolean(parentContext?.runDir || parentContext?.protectedDataDirs?.length);
	const effectiveIsolationVerified = parentHasRunDirGuard
		? parentContext?.isolationVerified === true && parsed.isolationVerified !== false
		: parsed.isolationVerified;
	return {
		parentSessionId,
		req: {
			...parsed,
			parentSessionId,
			depth: effectiveDepth,
			parentHasUser: effectiveParentHasUser,
			permission: parentIsTrusted ? parsed.permission : "ask",
			...(effectiveTainted ? { tainted: true, trustTier: effectiveTrustTier } : {}),
			...(mergedTaintSources.length ? { taintSources: mergedTaintSources } : {}),
			...(effectiveRunDir ? { runDir: effectiveRunDir } : {}),
			...(mergedProtectedDataDirs.length ? { protectedDataDirs: mergedProtectedDataDirs } : {}),
			...(effectiveIsolationVerified !== undefined ? { isolationVerified: effectiveIsolationVerified } : {}),
		},
	};
}

function childProjectTrust(deps: PiBotsHostDeps, childCwd: string): ChildProjectTrust {
	return resolveChildProjectTrust({
		parentCwd: deps.cwd,
		childCwd,
		isProjectTrusted: deps.projectTrusted,
	});
}

function attachChildContext(
	session: Awaited<ReturnType<typeof spawnBotChildSession>>,
	req: ReturnType<typeof parseSessionSpawnReq> & { parentSessionId?: string },
	parentSessionId: string | undefined,
	childContexts: ChildPermissionContextRegistry | undefined,
	parentMode: PiBotsHostDeps["parentMode"],
) {
	const getEffectiveMode = createChildPermissionModeResolver(req, parentMode);
	const register = () =>
		parentSessionId && childContexts
			? childContexts.register(session.sessionId, {
					parentSessionId,
					depth: req.depth,
					botName: req.botName ?? req.botId,
					effectiveMode: session.effectiveMode,
					getEffectiveMode,
					...(req.taskSummary ? { taskSummary: req.taskSummary } : {}),
					...(req.tainted ? { tainted: true, ...(req.trustTier ? { trustTier: req.trustTier } : {}) } : {}),
					...(req.taintSources?.length ? { taintSources: req.taintSources } : {}),
					...(req.runDir ? { runDir: req.runDir } : {}),
					...(req.protectedDataDirs?.length ? { protectedDataDirs: req.protectedDataDirs } : {}),
					...(req.isolationVerified !== undefined ? { isolationVerified: req.isolationVerified } : {}),
				})
			: undefined;
	let unregister = register();
	const clear = (expected: (() => void) | undefined) => {
		if (unregister !== expected) return;
		unregister?.();
		unregister = undefined;
	};
	const ensureRegistered = () => {
		unregister ??= register();
		return unregister;
	};
	const withClear = async (fn: () => Promise<void>) => {
		try {
			await fn();
		} finally {
			clear(unregister);
		}
	};
	return {
		session: {
			...session,
			prompt: async (text: string) => {
				const registration = ensureRegistered();
				try {
					await session.prompt(text);
				} finally {
					clear(registration);
				}
			},
			steer: async (text: string) => {
				ensureRegistered();
				await session.steer(text);
			},
			followUp: async (text: string) => {
				ensureRegistered();
				await session.followUp(text);
			},
			abort: () => withClear(() => session.abort()),
			dispose: () => withClear(async () => session.dispose()),
		},
	};
}
