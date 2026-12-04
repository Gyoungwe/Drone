import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	InlineExtension,
	ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { PermissionAuditLog, permissionAuditPath } from "./audit.ts";
import { createPermissionConfigLoader, type PermissionMode } from "./config.ts";
import type { PermissionConfirm } from "./confirm.ts";
import { evaluatedText, evaluatePermissionCall } from "./evaluate.ts";
import {
	PERMISSION_STATE_CHANNEL,
	type PermissionModeState,
	type PermissionStateRequest,
	queryPermissionState,
	registerModeCommand,
	restoreModeFromBranch,
	subscribePermissionMode,
} from "./mode.ts";
import {
	attachTaskAuthorizationListeners,
	type PermissionEventBus,
	TaskAuthorizations,
} from "./task-authorization.ts";
import { createWorkspacesLoader } from "./workspaces.ts";

export interface PermissionGateOptions {
	/** 会话项目根：路径工具解析后落在全部工作区根之外时，读写分离处置 */
	projectRoot?: string;
	/** 直接确认通道（携带元数据）；缺省回退 ctx.ui.select(..., { blockedKind: "permission" }) / ctx.ui.confirm */
	confirm?: PermissionConfirm;
	/** 会话权限模式实时读取（每次 tool_call 调，切换即时生效）；缺省恒 default */
	getMode?: () => PermissionMode;
	/** 本会话关掉项目内编辑自动放行 */
	manualProjectEdits?: () => boolean;
	/** Host/harness task grant: directories the user approved for this session's task. */
	taskWriteRoots?: (sessionId: string | undefined) => readonly string[] | undefined;
	/** Extra bot definition folders (kept for API compatibility). */
	botDefinitionDirs?: () => readonly string[];
	/** Mode that switches the fixed irreversible-command list off (fullAccess); defaults to getMode. */
	irreversibleMode?: () => PermissionMode;
}

/** 按会话权限模式的可变引用 */
export type PermissionModeRef = { current: PermissionMode; manualProjectEdits?: boolean };

export interface PermissionGateExtensions {
	gate: InlineExtension;
	finalCheck: InlineExtension;
}

export interface RegisterPermissionsOptions {
	agentDir?: string;
	projectRoot?: string;
	authorizations?: TaskAuthorizations;
	confirm?: PermissionConfirm;
}

const finalChecks = new WeakSet<InlineExtension>();

/**
 * 把复核扩展移到列表末尾（其余顺序不变）。SDK 先加载路径扩展，再按此顺序加载内联扩展，
 * 所以列表末尾即整条 tool_call 链的末尾。
 */
export function placeFinalPermissionCheckLast(factories: InlineExtension[]): InlineExtension[] {
	return [
		...factories.filter((factory) => !finalChecks.has(factory)),
		...factories.filter((factory) => finalChecks.has(factory)),
	];
}

function defaultAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function createModeAccessors(
	options: PermissionGateOptions | undefined,
	pushed: Partial<PermissionModeState>,
) {
	const getMode = (): PermissionMode => pushed.mode ?? options?.getMode?.() ?? "default";
	const manualProjectEdits = (): boolean =>
		pushed.manualProjectEdits ?? options?.manualProjectEdits?.() ?? false;
	const irreversibleMode = (): PermissionMode =>
		pushed.irreversibleMode ?? (options?.irreversibleMode ?? options?.getMode)?.() ?? getMode();
	return { getMode, manualProjectEdits, irreversibleMode };
}

/**
 * 门控与链尾复核：同一会话的两个扩展共用一份求值。
 * finalCheck 必须是最后加载的扩展（placeFinalPermissionCheckLast 保证）。
 */
export function makePermissionGateExtensions(
	agentDir: string,
	options?: PermissionGateOptions,
): PermissionGateExtensions {
	const projectRoot = options?.projectRoot ? resolve(options.projectRoot) : null;
	const approvals = new Map<string, { input: Record<string, unknown>; evaluated: string }>();
	let evaluate:
		| ((
				event: ToolCallEvent,
				ctx: ExtensionContext,
		  ) => Promise<{ block: boolean; reason: string } | undefined>)
		| undefined;

	const gate: InlineExtension = {
		name: "permission-gate",
		factory: (pi) => {
			const loadConfig = createPermissionConfigLoader(agentDir);
			const loadWorkspaces = createWorkspacesLoader(agentDir);
			const audit = new PermissionAuditLog(permissionAuditPath(agentDir));
			const sessionAllowed = new Set<string>();
			const pushed: Partial<PermissionModeState> = {};
			const accessors = createModeAccessors(options, pushed);
			let currentSessionId: string | undefined;
			const events = pi.events as PermissionEventBus | undefined;
			const detach: (() => void)[] = [];

			if (events) {
				detach.push(
					events.on(PERMISSION_STATE_CHANNEL, (raw) => {
						const req = raw as Partial<PermissionStateRequest> | null;
						if (req?.v !== 1 || typeof req.answer !== "function") return;
						req.answer({ managedByHost: true });
					}),
					subscribePermissionMode(
						events,
						() => currentSessionId,
						(patch) => Object.assign(pushed, patch),
					),
				);
			}

			const check = (event: ToolCallEvent, ctx: ExtensionContext) =>
				evaluatePermissionCall(event, ctx, {
					agentDir,
					projectRoot: () => projectRoot,
					loadConfig,
					loadWorkspaces,
					audit,
					sessionAllowed,
					...accessors,
					taskWriteRoots: (sessionId) => options?.taskWriteRoots?.(sessionId),
					confirm: options?.confirm,
				});
			evaluate = check;

			pi.on("session_start", (_event, ctx) => {
				currentSessionId = ctx.sessionManager?.getSessionId();
			});
			pi.on("tool_call", async (event, ctx) => {
				const result = await check(event, ctx);
				if (!result) {
					const input = (event.input ?? {}) as Record<string, unknown>;
					approvals.set(event.toolCallId, { input, evaluated: evaluatedText(event.toolName, input) });
				}
				return result;
			});
			pi.on("session_shutdown", () => {
				approvals.clear();
				sessionAllowed.clear();
				for (const off of detach.splice(0)) off();
			});
		},
	};

	const finalCheck: InlineExtension = {
		name: "permission-final-check",
		factory: (pi) => {
			pi.on("tool_call", async (event, ctx) => {
				const approval = approvals.get(event.toolCallId);
				approvals.delete(event.toolCallId);
				if (!approval || !evaluate) {
					return { block: true, reason: `Permission gate did not evaluate this ${event.toolName} call.` };
				}
				if (evaluatedText(event.toolName, approval.input) === approval.evaluated) return;
				return evaluate({ ...event, input: approval.input }, ctx);
			});
		},
	};
	finalChecks.add(finalCheck);
	return { gate, finalCheck };
}

/**
 * Pure Pi package entry for permission gate + `/mode` + `pi-core:task.authorized` bridge.
 * Yields to a host-owned inline `permission-gate` when `drone:permission.state/v1` answers `managedByHost: true`.
 */
export function registerPermissions(
	pi: ExtensionAPI,
	options?: RegisterPermissionsOptions,
): { authorizations: TaskAuthorizations; getModeState: () => PermissionModeState } {
	const agentDir = options?.agentDir ?? defaultAgentDir();
	const authorizations = options?.authorizations ?? new TaskAuthorizations();
	const loadConfig = createPermissionConfigLoader(agentDir);
	const loadWorkspaces = createWorkspacesLoader(agentDir);
	const audit = new PermissionAuditLog(permissionAuditPath(agentDir));
	const sessionAllowed = new Set<string>();
	const modeState: PermissionModeState = { mode: "default", manualProjectEdits: false };
	let managedByHost = false;
	let sessionId: string | undefined;
	let projectRoot: string | null = options?.projectRoot ? resolve(options.projectRoot) : null;
	let detach: (() => void)[] = [];

	const stopListeners = () => {
		for (const off of detach) off();
		detach = [];
	};

	const syncSession = (ctx: ExtensionContext) => {
		stopListeners();
		sessionId = ctx.sessionManager?.getSessionId();
		if (!options?.projectRoot && ctx.cwd) projectRoot = resolve(ctx.cwd);
		const events = pi.events as PermissionEventBus | undefined;
		const hostState = queryPermissionState(events, sessionId);
		managedByHost = hostState?.managedByHost === true;
		if (hostState?.mode) modeState.mode = hostState.mode;
		if (typeof hostState?.manualProjectEdits === "boolean") {
			modeState.manualProjectEdits = hostState.manualProjectEdits;
		}
		if (hostState?.irreversibleMode) modeState.irreversibleMode = hostState.irreversibleMode;
		if (!hostState?.mode) {
			const restored = restoreModeFromBranch(ctx);
			if (restored?.mode) modeState.mode = restored.mode;
			if (typeof restored?.manualProjectEdits === "boolean") {
				modeState.manualProjectEdits = restored.manualProjectEdits;
			}
		}
		if (events) {
			detach.push(
				subscribePermissionMode(
					events,
					() => sessionId,
					(patch) => Object.assign(modeState, patch),
				),
			);
			if (!managedByHost && sessionId && ctx.cwd) {
				detach.push(
					...attachTaskAuthorizationListeners(events, authorizations, { id: sessionId, cwd: ctx.cwd }),
				);
			}
		}
	};

	registerModeCommand(pi, modeState);
	pi.on("session_start", (_event, ctx) => syncSession(ctx));
	pi.on("session_tree", (_event, ctx) => {
		const restored = restoreModeFromBranch(ctx);
		if (restored?.mode) modeState.mode = restored.mode;
		if (typeof restored?.manualProjectEdits === "boolean") {
			modeState.manualProjectEdits = restored.manualProjectEdits;
		}
	});
	pi.on("tool_call", async (event, ctx) => {
		if (managedByHost) return;
		return evaluatePermissionCall(event, ctx, {
			agentDir,
			projectRoot: () => projectRoot,
			loadConfig,
			loadWorkspaces,
			audit,
			sessionAllowed,
			getMode: () => modeState.mode,
			manualProjectEdits: () => modeState.manualProjectEdits,
			irreversibleMode: () => modeState.irreversibleMode ?? modeState.mode,
			taskWriteRoots: (id) => authorizations.writeRoots(id),
			confirm: options?.confirm,
		});
	});
	pi.on("session_shutdown", () => {
		stopListeners();
		sessionAllowed.clear();
		if (sessionId) authorizations.forget(sessionId);
	});

	return { authorizations, getModeState: () => ({ ...modeState }) };
}
