import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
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
const HOST_GATE_SECRET_KEY = Symbol.for("@gyoungwe/drone-harness/host-permission-secret@1");

function hostGateSecret(): Buffer {
	const holder = globalThis as Record<PropertyKey, unknown>;
	const existing = holder[HOST_GATE_SECRET_KEY];
	if (Buffer.isBuffer(existing)) return existing;
	const secret = randomBytes(32);
	Object.defineProperty(holder, HOST_GATE_SECRET_KEY, {
		value: secret,
		writable: false,
		configurable: false,
		enumerable: false,
	});
	return secret;
}

function signHostGateChallenge(challenge: string, sessionId?: string): string {
	return createHmac("sha256", hostGateSecret())
		.update(`${sessionId ?? ""}\0${challenge}`)
		.digest("hex");
}

function verifyHostGateProof(challenge: string, sessionId: string | undefined, proof: unknown): boolean {
	if (typeof proof !== "string" || proof.length === 0) return false;
	const expected = Buffer.from(signHostGateChallenge(challenge, sessionId), "utf8");
	const actual = Buffer.from(proof, "utf8");
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function attachHostPermissionStateResponder(
	events: PermissionEventBus | undefined,
	getBoundSessionId: () => string | undefined,
	bindSessionId: (id: string) => void,
): () => void {
	if (!events) return () => undefined;
	return events.on(PERMISSION_STATE_CHANNEL, (raw) => {
		const req = raw as Partial<PermissionStateRequest> | null;
		if (req?.v !== 1 || typeof req.answer !== "function" || typeof req.challenge !== "string") return;
		if (req.challenge.length < 16) return;
		const boundSessionId = getBoundSessionId();
		if (boundSessionId !== undefined) {
			if (req.sessionId !== boundSessionId) return;
		} else if (typeof req.sessionId === "string" && req.sessionId.length > 0) {
			bindSessionId(req.sessionId);
		}
		req.answer({
			managedByHost: true,
			hostProof: signHostGateChallenge(req.challenge, req.sessionId),
		});
	});
}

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

function createFinalCheckExtension(
	approvals: Map<string, { input: Record<string, unknown>; evaluated: string }>,
	getEvaluate: () =>
		| ((
				event: ToolCallEvent,
				ctx: ExtensionContext,
		  ) => Promise<{ block: boolean; reason: string } | undefined>)
		| undefined,
): InlineExtension {
	const finalCheck: InlineExtension = {
		name: "permission-final-check",
		factory: (pi) => {
			pi.on("tool_call", async (event, ctx) => {
				const approval = approvals.get(event.toolCallId);
				approvals.delete(event.toolCallId);
				const evaluate = getEvaluate();
				if (!approval || !evaluate) {
					return { block: true, reason: `Permission gate did not evaluate this ${event.toolName} call.` };
				}
				const currentInput = (event.input ?? {}) as Record<string, unknown>;
				if (evaluatedText(event.toolName, currentInput) !== approval.evaluated) {
					return evaluate({ ...event, input: currentInput }, ctx);
				}
				if (evaluatedText(event.toolName, approval.input) !== approval.evaluated) {
					return evaluate({ ...event, input: approval.input }, ctx);
				}
				return;
			});
		},
	};
	finalChecks.add(finalCheck);
	return finalCheck;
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
					taskWriteRoots: (sessionId) => options?.taskWriteRoots?.(sessionId),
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
	authorizations: TaskAuthorizations;
	getModeState: () => PermissionModeState;
};

const registeredPermissionPis = new WeakMap<object, RegisterPermissionsHandle>();
const activeSessionOwners = new WeakMap<object, Map<string, symbol>>();

function claimSessionOwner(bus: object | undefined, sessionId: string | undefined, owner: symbol): boolean {
	if (!bus || !sessionId) return true;
	let bySession = activeSessionOwners.get(bus);
	if (!bySession) {
		bySession = new Map();
		activeSessionOwners.set(bus, bySession);
	}
	const current = bySession.get(sessionId);
	if (current && current !== owner) return false;
	bySession.set(sessionId, owner);
	return true;
}

function releaseSessionOwner(bus: object | undefined, sessionId: string | undefined, owner: symbol): void {
	if (!bus || !sessionId) return;
	const bySession = activeSessionOwners.get(bus);
	if (bySession?.get(sessionId) === owner) bySession.delete(sessionId);
}

function activateSessionGate(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	sessionId: string | undefined,
	getSessionId: () => string | undefined,
	modeState: PermissionModeState,
	authorizations: TaskAuthorizations,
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
	if (!managedByHost && sessionId && ctx.cwd) {
		detach.push(...attachTaskAuthorizationListeners(events, authorizations, { id: sessionId, cwd: ctx.cwd }));
	}
	return managedByHost;
}

function createGateEvalOptions(
	agentDir: string,
	getProjectRoot: () => string | null,
	modeState: PermissionModeState,
	authorizations: TaskAuthorizations,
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
		taskWriteRoots: (id: string | undefined) => authorizations.writeRoots(id),
		confirm,
	};
}

/**
 * Pure Pi package entry for permission gate + `/mode` + `pi-core:task.authorized` bridge.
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
	const authorizations = options?.authorizations ?? new TaskAuthorizations();
	const modeState: PermissionModeState = { mode: "default", manualProjectEdits: false };
	const evalOptions = createGateEvalOptions(
		agentDir,
		() => projectRoot,
		modeState,
		authorizations,
		options?.confirm,
	);
	let managedByHost = false;
	let shadowedByPeer = false;
	let sessionId: string | undefined;
	let projectRoot: string | null = options?.projectRoot ? resolve(options.projectRoot) : null;
	const detach: (() => void)[] = [];
	const stopListeners = () => {
		for (const off of detach.splice(0)) off();
	};

	registerModeCommand(pi, modeState);
	pi.on("session_start", (_event, ctx) => {
		stopListeners();
		releaseSessionOwner(bus, sessionId, owner);
		sessionId = ctx.sessionManager?.getSessionId();
		shadowedByPeer = !claimSessionOwner(bus, sessionId, owner);
		if (shadowedByPeer) return;
		if (!options?.projectRoot && ctx.cwd) projectRoot = resolve(ctx.cwd);
		managedByHost = activateSessionGate(
			pi,
			ctx,
			sessionId,
			() => sessionId,
			modeState,
			authorizations,
			detach,
		);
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
		shadowedByPeer = false;
		evalOptions.sessionAllowed.clear();
		if (sessionId) authorizations.forget(sessionId);
	});
	const handle: RegisterPermissionsHandle = { authorizations, getModeState: () => ({ ...modeState }) };
	registeredPermissionPis.set(pi as unknown as object, handle);
	return handle;
}
