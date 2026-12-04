import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PermissionMode } from "./config.ts";
import type { PermissionEventBus } from "./task-authorization.ts";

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
}

export interface PermissionStateRequest {
	v: 1;
	sessionId?: string;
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
): Partial<PermissionModeState> | undefined {
	if (!events) return undefined;
	let answer: Partial<PermissionModeState> | undefined;
	let open = true;
	const request: PermissionStateRequest = {
		v: 1,
		...(sessionId ? { sessionId } : {}),
		answer: (state) => {
			if (!open || typeof state !== "object" || state === null) return;
			answer = { ...answer, ...state };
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
	return events.on(PERMISSION_MODE_CHANNEL, (raw) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as PermissionModeEvent;
		if (payload.v !== 1) return;
		const currentSessionId = getSessionId();
		if (payload.sessionId && currentSessionId && payload.sessionId !== currentSessionId) return;
		const patch: Partial<PermissionModeState> = {};
		if (payload.mode !== undefined) {
			const normalized = normalizePermissionMode(payload.mode);
			if (normalized) {
				patch.mode = normalized.mode;
				if (normalized.manualProjectEdits !== undefined) {
					patch.manualProjectEdits = normalized.manualProjectEdits;
				}
			}
		}
		if (typeof payload.manualProjectEdits === "boolean") {
			patch.manualProjectEdits = payload.manualProjectEdits;
		}
		if (payload.irreversibleMode === "default" || payload.irreversibleMode === "fullAccess") {
			patch.irreversibleMode = payload.irreversibleMode;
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
		return {
			mode: normalized.mode,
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
	state: PermissionModeState,
	onUpdate?: (next: PermissionModeState) => void,
): void {
	if (typeof pi.registerCommand !== "function") return;
	pi.registerCommand("mode", {
		description: "Show or switch permission mode (default | auto | fullAccess | strict)",
		handler: async (args, ctx) => {
			const arg = (args ?? "").trim();
			if (!arg) {
				const label =
					state.mode === "fullAccess" ? "fullAccess" : state.manualProjectEdits ? "strict" : "default";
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
			state.mode = normalized.mode;
			state.manualProjectEdits = Boolean(normalized.manualProjectEdits);
			onUpdate?.(state);
			if (typeof pi.appendEntry === "function") {
				pi.appendEntry(PERMISSION_MODE_ENTRY, {
					v: 1,
					mode: state.mode,
					manualProjectEdits: state.manualProjectEdits,
				});
			}
			if (ctx.hasUI) ctx.ui.notify(`Permission mode set to ${arg}.`, "info");
		},
	});
}
