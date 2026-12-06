import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PermissionMode } from "./config.ts";

export interface PermissionEventBus {
	on(channel: string, handler: (data: unknown) => void): () => void;
	emit(channel: string, data: unknown): void;
}

/** Host pushes live mode changes to the permission gate on this topic. */
export const PERMISSION_MODE_CHANNEL = "drone:permission.mode/v1";
/** Permission gate queries initial mode / host-managed ownership synchronously on session start. */
export const PERMISSION_STATE_CHANNEL = "drone:permission.state/v1";
/** Session entry type used by `/mode` in standalone Pi. */
export const PERMISSION_MODE_ENTRY = "drone-permission-mode-v1";

export type PermissionModeInput = PermissionMode | "auto" | "strict";

export interface PermissionModeState {
	mode: PermissionMode;
	manualProjectEdits: boolean;
	irreversibleMode?: PermissionMode;
	/** True when the Drone host owns the inline permission gate for this session. */
	managedByHost?: boolean;
	/** Host HMAC proof bound to `PermissionStateRequest.challenge` (never forgeable over `pi.events`). */
	hostProof?: string;
}

export interface PermissionStateRequest {
	v: 1;
	sessionId?: string;
	/** Per-query random nonce that the real host permission gate signs to prove ownership. */
	challenge?: string;
	answer(state: Partial<PermissionModeState>): void;
}

export interface PermissionModeEvent {
	v: 1;
	sessionId?: string;
	mode?: PermissionModeInput;
	manualProjectEdits?: boolean;
	irreversibleMode?: PermissionMode;
}

const VALID_MODES = new Set<string>(["default", "auto", "fullAccess", "strict"]);

export function normalizePermissionMode(
	raw: unknown,
): { mode: PermissionMode; manualProjectEdits?: boolean } | undefined {
	if (typeof raw !== "string" || !VALID_MODES.has(raw)) return undefined;
	if (raw === "fullAccess") return { mode: "fullAccess", manualProjectEdits: false };
	if (raw === "strict") return { mode: "default", manualProjectEdits: true };
	return { mode: "default", manualProjectEdits: false };
}

export function queryPermissionState(
	events: PermissionEventBus | undefined,
	sessionId?: string,
	challenge?: string,
	verifyHostProof?: (challenge: string, proof: unknown) => boolean,
): Partial<PermissionModeState> | undefined {
	if (!events) return undefined;
	let answer: Partial<PermissionModeState> | undefined;
	let open = true;
	const request: PermissionStateRequest = {
		v: 1,
		...(sessionId ? { sessionId } : {}),
		...(challenge ? { challenge } : {}),
		answer: (state) => {
			if (!open || typeof state !== "object" || state === null) return;
			// Security invariant: only accept `managedByHost: true` when backed by a verified host proof
			// for this query's fresh challenge nonce. Never let an untrusted listener disable permissions
			// or escalate mode over `pi.events`.
			if (state.managedByHost === true && challenge && verifyHostProof?.(challenge, state.hostProof)) {
				answer = { ...answer, managedByHost: true };
			}
		},
	};
	events.emit(PERMISSION_STATE_CHANNEL, request);
	open = false;
	return answer;
}

export function subscribePermissionMode(
	events: PermissionEventBus | undefined,
	getSessionId: () => string | undefined,
	onChange: (patch: Partial<PermissionModeState>) => void,
): () => void {
	if (!events) return () => undefined;
	// Security invariant: `pi.events` is shared with untrusted extensions, so bus messages
	// may only tighten (narrow) permission mode — never escalate to `fullAccess` or clear `strict`.
	return events.on(PERMISSION_MODE_CHANNEL, (raw) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as PermissionModeEvent;
		if (payload.v !== 1) return;
		const currentSessionId = getSessionId();
		if (payload.sessionId && currentSessionId && payload.sessionId !== currentSessionId) return;
		const patch: Partial<PermissionModeState> = {};
		if (payload.mode !== undefined) {
			const normalized = normalizePermissionMode(payload.mode);
			if (normalized && normalized.mode === "default") {
				patch.mode = "default";
				if (normalized.manualProjectEdits === true) patch.manualProjectEdits = true;
			}
		}
		if (payload.manualProjectEdits === true) {
			patch.manualProjectEdits = true;
		}
		if (payload.irreversibleMode === "default") {
			patch.irreversibleMode = "default";
		}
		if (Object.keys(patch).length > 0) onChange(patch);
	});
}

export function restoreModeFromBranch(ctx: ExtensionContext): Partial<PermissionModeState> | undefined {
	const branch = ctx.sessionManager?.getBranch?.();
	if (!Array.isArray(branch)) return undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as { type?: string; customType?: string; data?: Record<string, unknown> };
		if (entry?.type !== "custom" || entry.customType !== PERMISSION_MODE_ENTRY || !entry.data) continue;
		const normalized = normalizePermissionMode(entry.data.mode);
		if (!normalized) continue;
		// Never auto-restore `fullAccess` from a custom branch entry (any extension can append entries,
		// and fullAccess is intentionally session-ephemeral).
		return {
			mode: "default",
			manualProjectEdits:
				typeof entry.data.manualProjectEdits === "boolean"
					? entry.data.manualProjectEdits
					: Boolean(normalized.manualProjectEdits),
		};
	}
	return undefined;
}

export function registerModeCommand(
	pi: ExtensionAPI,
	state: PermissionModeState | (() => PermissionModeState),
	onUpdate?: (next: PermissionModeState) => void,
): void {
	if (typeof pi.registerCommand !== "function") return;
	pi.registerCommand("mode", {
		description: "Show or switch permission mode (default | auto | fullAccess | strict)",
		handler: async (args, ctx) => {
			const current = typeof state === "function" ? state() : state;
			const arg = (args ?? "").trim();
			if (!arg) {
				const label =
					current.mode === "fullAccess" ? "fullAccess" : current.manualProjectEdits ? "strict" : "default";
				if (ctx.hasUI) ctx.ui.notify(`Permission mode: ${label}`, "info");
				return;
			}
			const normalized = normalizePermissionMode(arg);
			if (!normalized) {
				if (ctx.hasUI) {
					ctx.ui.notify(
						`Unknown mode "${arg}". Expected one of: default, auto, fullAccess, strict.`,
						"warning",
					);
				}
				return;
			}
			current.mode = normalized.mode;
			current.manualProjectEdits = Boolean(normalized.manualProjectEdits);
			onUpdate?.(current);
			if (typeof pi.appendEntry === "function") {
				pi.appendEntry(PERMISSION_MODE_ENTRY, {
					v: 1,
					mode: current.mode,
					manualProjectEdits: current.manualProjectEdits,
				});
			}
			if (ctx.hasUI) ctx.ui.notify(`Permission mode set to ${arg}.`, "info");
		},
	});
}

type SessionOwner = { owner: symbol; modeState: PermissionModeState };
const activeSessionOwners = new WeakMap<object, Map<string, SessionOwner>>();

export function claimSessionOwner(
	bus: object | undefined,
	sessionId: string | undefined,
	owner: symbol,
	modeState: PermissionModeState,
): boolean {
	if (!bus || !sessionId) return true;
	let bySession = activeSessionOwners.get(bus);
	if (!bySession) {
		bySession = new Map();
		activeSessionOwners.set(bus, bySession);
	}
	const current = bySession.get(sessionId);
	if (current && current.owner !== owner) return false;
	bySession.set(sessionId, { owner, modeState });
	return true;
}

export function releaseSessionOwner(
	bus: object | undefined,
	sessionId: string | undefined,
	owner: symbol,
): void {
	if (!bus || !sessionId) return;
	const bySession = activeSessionOwners.get(bus);
	if (bySession?.get(sessionId)?.owner === owner) bySession.delete(sessionId);
}

export function activeSessionModeState(
	bus: object | undefined,
	sessionId: string | undefined,
	fallback: PermissionModeState,
): PermissionModeState {
	return (bus && sessionId ? activeSessionOwners.get(bus)?.get(sessionId)?.modeState : undefined) ?? fallback;
}
