import { randomBytes } from "node:crypto";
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
	attachHostPermissionStateResponder,
	createFinalCheckExtension,
	placeFinalPermissionCheckLast,
	verifyHostGateProof,
} from "./host-proof.ts";
import {
	activeSessionModeState,
	claimSessionOwner,
	type PermissionEventBus,
	type PermissionModeState,
	queryPermissionState,
	registerModeCommand,
	releaseSessionOwner,
	restoreModeFromBranch,
	subscribePermissionMode,
} from "./mode.ts";
import { createWorkspacesLoader } from "./workspaces.ts";

export { placeFinalPermissionCheckLast };

export interface PermissionGateOptions {
	/** 会话项目根：路径工具解析后落在全部工作区根之外时，读写分离处置 */
	projectRoot?: string;
	/** 直接确认通道（携带元数据）；缺省回退 ctx.ui.select(..., { blockedKind: "permission" }) / ctx.ui.confirm */
	confirm?: PermissionConfirm;
	/** 会话权限模式实时读取（每次 tool_call 调，切换即时生效）；缺省恒 default */
	getMode?: () => PermissionMode;
	/** 本会话关掉项目内编辑自动放行 */
	manualProjectEdits?: () => boolean;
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
	confirm?: PermissionConfirm;
	/** Register the interactive `/mode` slash command (disable on readonly peer entries to avoid Pi renaming `/mode` to `/mode:1` & `/mode:2`). */
	registerCommand?: boolean;
}

function defaultAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function createModeAccessors(options: PermissionGateOptions | undefined) {
	const getMode = (): PermissionMode => options?.getMode?.() ?? "default";
	const manualProjectEdits = (): boolean => options?.manualProjectEdits?.() ?? false;
	const irreversibleMode = (): PermissionMode =>
		(options?.irreversibleMode ?? options?.getMode)?.() ?? getMode();
	return { getMode, manualProjectEdits, irreversibleMode };
}

function applyRestoredMode(modeState: PermissionModeState, ctx: ExtensionContext): void {
	const restored = restoreModeFromBranch(ctx);
	if (restored?.mode) modeState.mode = restored.mode;
	if (typeof restored?.manualProjectEdits === "boolean") {
		modeState.manualProjectEdits = restored.manualProjectEdits;
	}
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
			const accessors = createModeAccessors(options);
			let boundSessionId: string | undefined;
			const detachHostState = attachHostPermissionStateResponder(
				pi.events as PermissionEventBus | undefined,
				() => boundSessionId,
				(id) => {
					boundSessionId = id;
				},
			);
			pi.on("session_start", (_event, ctx) => {
				const id = ctx.sessionManager?.getSessionId();
				if (id) boundSessionId = id;
			});
			const check = (event: ToolCallEvent, ctx: ExtensionContext) =>
				evaluatePermissionCall(event, ctx, {
					agentDir,
					projectRoot: () => projectRoot,
					loadConfig,
					loadWorkspaces,
					audit,
					sessionAllowed,
					...accessors,
					confirm: options?.confirm,
				});
			evaluate = check;

			pi.on("tool_call", async (event, ctx) => {
				const result = await check(event, ctx);
				if (!result) {
					const input = (event.input ?? {}) as Record<string, unknown>;
					approvals.set(event.toolCallId, { input, evaluated: evaluatedText(event.toolName, input) });
				}
				return result;
			});
			pi.on("session_shutdown", () => {
				boundSessionId = undefined;
				approvals.clear();
				sessionAllowed.clear();
				detachHostState();
			});
		},
	};

	const finalCheck = createFinalCheckExtension(approvals, () => evaluate);
	return { gate, finalCheck };
}

type RegisterPermissionsHandle = {
	getModeState: () => PermissionModeState;
};

const registeredPermissionPis = new WeakMap<object, RegisterPermissionsHandle>();

function activateSessionGate(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	sessionId: string | undefined,
	getSessionId: () => string | undefined,
	modeState: PermissionModeState,
	detach: (() => void)[],
): boolean {
	const events = pi.events as PermissionEventBus | undefined;
	const challenge = randomBytes(16).toString("hex");
	const hostState = queryPermissionState(events, sessionId, challenge, (nonce, proof) =>
		verifyHostGateProof(nonce, sessionId, proof),
	);
	const managedByHost = hostState?.managedByHost === true;
	applyRestoredMode(modeState, ctx);
	if (!events) return managedByHost;
	detach.push(subscribePermissionMode(events, getSessionId, (patch) => Object.assign(modeState, patch)));
	return managedByHost;
}

function createGateEvalOptions(
	agentDir: string,
	getProjectRoot: () => string | null,
	modeState: PermissionModeState,
	confirm?: PermissionConfirm,
) {
	return {
		agentDir,
		projectRoot: getProjectRoot,
		loadConfig: createPermissionConfigLoader(agentDir),
		loadWorkspaces: createWorkspacesLoader(agentDir),
		audit: new PermissionAuditLog(permissionAuditPath(agentDir)),
		sessionAllowed: new Set<string>(),
		getMode: () => modeState.mode,
		manualProjectEdits: () => modeState.manualProjectEdits,
		irreversibleMode: () => modeState.irreversibleMode ?? modeState.mode,
		confirm,
	};
}

/**
 * Pure Pi package entry for permission gate + `/mode`.
 * Deduped per `ExtensionAPI` and per `(pi.events, sessionId)` so loading both main and readonly
 * entries in one session activates once without blocking sibling sessions that share an event bus.
 * Yields to a host-owned inline `permission-gate` ONLY when `makePermissionGateExtensions`
 * registered itself on this exact `pi.events` instance (never via untrusted bus replies).
 */
export function registerPermissions(
	pi: ExtensionAPI,
	options?: RegisterPermissionsOptions,
): RegisterPermissionsHandle {
	const existing = registeredPermissionPis.get(pi as unknown as object);
	if (existing) return existing;

	const bus = pi.events as unknown as object | undefined;
	const owner = Symbol("permissions");
	const agentDir = options?.agentDir ?? defaultAgentDir();
	const modeState: PermissionModeState = { mode: "default", manualProjectEdits: false };
	const evalOptions = createGateEvalOptions(agentDir, () => projectRoot, modeState, options?.confirm);
	let managedByHost = false;
	let shadowedByPeer = false;
	let sessionId: string | undefined;
	let projectRoot: string | null = options?.projectRoot ? resolve(options.projectRoot) : null;
	const detach: (() => void)[] = [];
	const stopListeners = () => {
		for (const off of detach.splice(0)) off();
	};

	if (options?.registerCommand !== false) {
		registerModeCommand(pi, () => activeSessionModeState(bus, sessionId, modeState));
	}
	pi.on("session_start", (_event, ctx) => {
		stopListeners();
		releaseSessionOwner(bus, sessionId, owner);
		sessionId = ctx.sessionManager?.getSessionId();
		shadowedByPeer = !claimSessionOwner(bus, sessionId, owner, modeState);
		if (shadowedByPeer) return;
		if (!options?.projectRoot && ctx.cwd) projectRoot = resolve(ctx.cwd);
		managedByHost = activateSessionGate(pi, ctx, sessionId, () => sessionId, modeState, detach);
	});
	pi.on("session_tree", (_event, ctx) => {
		if (!shadowedByPeer) applyRestoredMode(modeState, ctx);
	});
	pi.on("tool_call", async (event, ctx) => {
		if (managedByHost || shadowedByPeer) return;
		return evaluatePermissionCall(event, ctx, evalOptions);
	});
	pi.on("session_shutdown", () => {
		stopListeners();
		releaseSessionOwner(bus, sessionId, owner);
		managedByHost = false;
		shadowedByPeer = false;
		evalOptions.sessionAllowed.clear();
		sessionId = undefined;
	});
	const handle: RegisterPermissionsHandle = {
		getModeState: () => ({ ...activeSessionModeState(bus, sessionId, modeState) }),
	};
	registeredPermissionPis.set(pi as unknown as object, handle);
	return handle;
}
