import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type PermissionConfirm,
	type PermissionEventBus,
	type PermissionModeState,
	permissionAuditPath,
} from "@gyoungwe/drone-contracts/permissions";
import { PermissionAuditLog } from "./audit.ts";
import { createPermissionConfigLoader } from "./config.ts";
import { evaluatePermissionCall } from "./evaluate.ts";
import { isHostedStart } from "./host-proof.ts";
import { lookupPiToolAnnotations } from "./mcp-guard.ts";
import {
	activeSessionModeState,
	claimSessionOwner,
	registerModeCommand,
	releaseSessionOwner,
	restoreModeFromBranch,
	subscribePermissionMode,
} from "./mode.ts";
import { createWorkspacesLoader } from "./workspaces.ts";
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

function applyRestoredMode(modeState: PermissionModeState, ctx: ExtensionContext): void {
	const restored = restoreModeFromBranch(ctx);
	if (restored?.mode) modeState.mode = restored.mode;
	if (typeof restored?.manualProjectEdits === "boolean") {
		modeState.manualProjectEdits = restored.manualProjectEdits;
	}
}

type RegisterPermissionsHandle = {
	getModeState: () => PermissionModeState;
};

const registeredPermissionPis = new WeakMap<object, RegisterPermissionsHandle>();

function activateSessionGate(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	getSessionId: () => string | undefined,
	modeState: PermissionModeState,
	detach: (() => void)[],
): void {
	const events = pi.events as PermissionEventBus | undefined;
	applyRestoredMode(modeState, ctx);
	if (!events) return;
	detach.push(subscribePermissionMode(events, getSessionId, (patch) => Object.assign(modeState, patch)));
}

export function createGateEvalOptions(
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
 * registered the same session_start context (never via untrusted bus replies).
 */
export function registerPermissions(
	pi: ExtensionAPI,
	options?: RegisterPermissionsOptions,
): RegisterPermissionsHandle {
	const existing = registeredPermissionPis.get(pi);
	if (existing) return existing;

	const bus = pi.events;
	const owner = Symbol("permissions");
	const agentDir = options?.agentDir ?? defaultAgentDir();
	const modeState: PermissionModeState = { mode: "default", manualProjectEdits: false };
	const evalOptions = createGateEvalOptions(agentDir, () => projectRoot, modeState, options?.confirm);
	let start: ExtensionContext | undefined;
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
		start = ctx;
		activateSessionGate(pi, ctx, () => sessionId, modeState, detach);
	});
	pi.on("session_tree", (_event, ctx) => {
		if (!shadowedByPeer) applyRestoredMode(modeState, ctx);
	});
	pi.on("tool_call", async (event, ctx) => {
		if (shadowedByPeer || isHostedStart(start)) return;
		return evaluatePermissionCall(event, ctx, {
			...evalOptions,
			getMcpToolMeta: (toolName) => {
				const annotations = lookupPiToolAnnotations(pi, toolName);
				return annotations ? { annotations } : undefined;
			},
		});
	});
	pi.on("session_shutdown", () => {
		stopListeners();
		releaseSessionOwner(bus, sessionId, owner);
		start = undefined;
		shadowedByPeer = false;
		evalOptions.sessionAllowed.clear();
		sessionId = undefined;
	});
	const handle: RegisterPermissionsHandle = {
		getModeState: () => ({ ...activeSessionModeState(bus, sessionId, modeState) }),
	};
	registeredPermissionPis.set(pi, handle);
	return handle;
}
